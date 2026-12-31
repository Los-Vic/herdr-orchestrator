import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_ROLES,
  type ConfigScope,
  type HarnessConfig,
  type HarnessConfigWithSources,
  type IsolationMode,
  type ParentModelRef,
  type PartialRoleSpec,
  type PlacementMode,
  type RoleSpec,
  type ThinkingLevel,
  type WorkerRuntimeMode,
  VALID_THINKING,
  cloneBuiltinRoles,
  cloneRoleSpec,
  getConfigFilePath,
  loadHarnessConfig,
  loadHarnessConfigWithSources,
  readRawHarnessFile,
  removeRoleFromConfig,
  resolveRoleModel,
  restoreRoleInConfig,
  sanitizeRoleId,
  saveRoleToConfig,
  saveTierToConfig,
  writeRawHarnessFile,
} from "./config.ts";

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const RECOMMENDED_TIERS: ReadonlyArray<{ name: string; defaultThinking: ThinkingLevel; hint: string }> = [
  { name: "deep", defaultThinking: "high", hint: "深度推理 / 复杂架构设计" },
  { name: "plan", defaultThinking: "medium", hint: "规划 / 独立代码审查" },
  { name: "fast", defaultThinking: "medium", hint: "快速实现 / 日常编码" },
  { name: "lite", defaultThinking: "low", hint: "轻量侦察 / 检索汇总" },
];

const SUBCOMMANDS = ["list", "show", "add", "edit", "remove", "reset", "tiers", "init"] as const;

const READONLY_TOOLS_PRESET = ["read", "grep", "find", "ls", "bash"];
const NO_ASK_USER_PRESET = ["-ask_user"];

export interface RoleCompletionItem {
  value: string;
  label: string;
  description?: string;
}

function getParentThinking(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): ThinkingLevel | undefined {
  const fromPi = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
  const candidate = fromPi ?? ctx.thinkingLevel;
  return candidate && VALID_THINKING.has(candidate) ? (candidate as ThinkingLevel) : undefined;
}

function toParentModelRef(ctx: ExtensionCommandContext): ParentModelRef | undefined {
  if (!ctx.model?.provider || !ctx.model?.id) return undefined;
  return { provider: ctx.model.provider, id: ctx.model.id };
}

function formatModelSummary(
  roleId: string,
  roleSpec: RoleSpec,
  config: HarnessConfig,
  parentModel?: ParentModelRef,
  parentThinking?: ThinkingLevel,
): string {
  try {
    const resolved = resolveRoleModel(roleId, roleSpec, config, parentModel, parentThinking);
    if (resolved.inherited) {
      const base = `inherit -> ${resolved.provider}/${resolved.model}:${resolved.thinking}`;
      return resolved.fallbackFromTier ? `${base} (fallback from ${resolved.fallbackFromTier})` : base;
    }
    return `${resolved.tierId} -> ${resolved.provider}/${resolved.model}:${resolved.thinking}`;
  } catch {
    if (!roleSpec.tier || roleSpec.tier === "inherit") {
      return "inherit (当前无模型)";
    }
    return `tier:${roleSpec.tier} (未定义且当前无模型)`;
  }
}

export function formatRolesList(
  loaded: HarnessConfigWithSources,
  parentModel?: ParentModelRef,
  parentThinking?: ThinkingLevel,
): string {
  const entries = Object.entries(loaded.config.roles);
  const lines: string[] = [];

  if (entries.length === 0) {
    lines.push("当前无任何生效角色。");
  } else {
    lines.push(`生效角色 (${entries.length}):`);
    for (const [roleId, spec] of entries) {
      const source = loaded.roleSources[roleId] ?? "builtin";
      const modelSummary = formatModelSummary(roleId, spec, loaded.config, parentModel, parentThinking);
      const access = spec.writable ? "writable" : "readonly";
      const concurrency = spec.singleton ? "singleton" : "parallel";
      const extras: string[] = [];
      if (spec.tools && spec.tools.length > 0) extras.push(`tools=${spec.tools.join(",")}`);
      if (spec.maxTurnsHint !== undefined) extras.push(`turns<=${spec.maxTurnsHint}`);
      if (spec.waitTimeout !== undefined) extras.push(`timeout=${spec.waitTimeout}s`);
      if (spec.keepIdleSeconds !== undefined) extras.push(`keepIdle=${spec.keepIdleSeconds}s`);
      else if (spec.autoCloseOnDone !== undefined) extras.push(`autoClose=${spec.autoCloseOnDone}`);
      const extraPart = extras.length > 0 ? ` | ${extras.join(" ")}` : "";
      lines.push(
        `- ${roleId} [${source}] -> ${modelSummary} | ${access} | ${concurrency} | term=${spec.terminal} | ${spec.placement}${extraPart}`,
      );
    }
  }

  if (loaded.disabledBuiltinRoles.length > 0) {
    lines.push(
      `已屏蔽内置角色: ${loaded.disabledBuiltinRoles.join(", ")}（可用 /roles reset <id> 恢复）`,
    );
  }

  return lines.join("\n");
}

export function formatRoleDetail(
  roleId: string,
  loaded: HarnessConfigWithSources,
  parentModel?: ParentModelRef,
  parentThinking?: ThinkingLevel,
): string | null {
  const spec = loaded.config.roles[roleId];
  if (!spec) return null;
  const source = loaded.roleSources[roleId] ?? "builtin";
  const modelSummary = formatModelSummary(roleId, spec, loaded.config, parentModel, parentThinking);

  const lines = [
    `角色: ${roleId} [${source}]`,
    `description: ${spec.description ?? "(无)"}`,
    `tier: ${spec.tier ?? "inherit"}`,
    `解析模型: ${modelSummary}`,
    `thinking 覆盖: ${spec.thinking ?? "(沿用档位/主会话默认)"}`,
    `terminal: ${spec.terminal}`,
    `runtime: ${spec.runtime ?? "auto"}`,
    `isolation: ${spec.isolation ?? (spec.writable ? "overlay" : "none")}`,
    `placement: ${spec.placement}`,
    `writable: ${spec.writable}`,
    `singleton: ${spec.singleton}`,
    `tools: ${spec.tools && spec.tools.length > 0 ? spec.tools.join(", ") : "(默认全部工具)"}`,
    ...(spec.verify && spec.verify.length > 0 ? [`verify: ${spec.verify.join(" && ")}`] : []),
    ...(spec.maxRepairTurns !== undefined ? [`maxRepairTurns: ${spec.maxRepairTurns}`] : []),
    ...(spec.inprocExtensions && spec.inprocExtensions.length > 0
      ? [`inprocExtensions: ${spec.inprocExtensions.join(", ")}`]
      : []),
    `maxTurnsHint: ${spec.maxTurnsHint ?? "(不限制)"}`,
    `waitTimeout: ${spec.waitTimeout !== undefined ? `${spec.waitTimeout}s` : `(默认 ${loaded.config.layout.defaultWaitTimeout}s)`}`,
    `autoCloseOnDone: ${spec.autoCloseOnDone !== undefined ? String(spec.autoCloseOnDone) : `(沿用全局 ${loaded.config.layout.autoCloseOnDone})`}`,
    `keepIdleSeconds: ${spec.keepIdleSeconds !== undefined ? `${spec.keepIdleSeconds}s` : "(不保留，按 autoCloseOnDone 回收)"}`,
    `prompt: ${spec.prompt ?? "(无)"}`,
    `allowGitCommit: ${Boolean(spec.allowGitCommit)}`,
    `allowNestedDispatch: ${Boolean(spec.allowNestedDispatch)}`,
  ];
  return lines.join("\n");
}

export function formatTiersList(loaded: HarnessConfigWithSources): string {
  const entries = Object.entries(loaded.config.tiers);
  if (entries.length === 0) {
    return "当前未配置任何模型档位（tiers 为空，内置角色默认继承主会话模型）。";
  }
  const lines = [`模型档位 (${entries.length}):`];
  for (const [name, spec] of entries) {
    const src = loaded.tierSources[name] ?? "global";
    lines.push(`- ${name} [${src}] -> ${spec.provider}/${spec.model}:${spec.thinking}`);
  }
  return lines.join("\n");
}

function getOverrideRoleIds(cwd: string): {
  globalOverrides: Set<string>;
  projectOverrides: Set<string>;
  allIds: string[];
} {
  const loaded = loadHarnessConfigWithSources(cwd);
  const globalOverrides = new Set<string>();
  const projectOverrides = new Set<string>();

  if (loaded.hasGlobalFile) {
    const raw = readRawHarnessFile(loaded.globalFile);
    if (raw.roles) {
      for (const id of Object.keys(raw.roles)) globalOverrides.add(id);
    }
  }
  if (loaded.hasProjectFile) {
    const raw = readRawHarnessFile(loaded.projectFile);
    if (raw.roles) {
      for (const id of Object.keys(raw.roles)) projectOverrides.add(id);
    }
  }

  const all = new Set<string>([
    ...globalOverrides,
    ...projectOverrides,
    ...loaded.disabledBuiltinRoles,
  ]);
  return {
    globalOverrides,
    projectOverrides,
    allIds: Array.from(all),
  };
}

export function getRolesArgumentCompletions(
  prefix: string,
  cwd: string = process.cwd(),
): RoleCompletionItem[] | null {
  const hasSpace = /\s/.test(prefix);
  if (!hasSpace) {
    const needle = prefix.toLowerCase();
    const matches = SUBCOMMANDS.filter((cmd) => cmd.startsWith(needle)).map((cmd) => ({
      value: cmd,
      label: cmd,
    }));
    return matches.length > 0 ? matches : null;
  }

  const match = prefix.match(/^(\S+)\s+(.*)$/);
  if (!match) return null;
  const sub = match[1].toLowerCase();
  const argPrefix = match[2].toLowerCase();

  let candidates: string[] = [];
  if (
    sub === "show" ||
    sub === "edit" ||
    sub === "remove" ||
    sub === "rm" ||
    sub === "delete" ||
    sub === "disable"
  ) {
    try {
      candidates = Object.keys(loadHarnessConfig(cwd).roles);
    } catch {
      candidates = Object.keys(BUILTIN_ROLES);
    }
  } else if (sub === "reset" || sub === "restore") {
    try {
      candidates = getOverrideRoleIds(cwd).allIds;
    } catch {
      candidates = [];
    }
  } else if (sub === "init") {
    candidates = ["global", "project"];
  } else {
    return null;
  }

  const items = candidates
    .filter((c) => c.toLowerCase().startsWith(argPrefix))
    .map((c) => ({
      value: `${sub} ${c}`,
      label: c,
    }));
  return items.length > 0 ? items : null;
}

async function pickScope(
  ctx: ExtensionCommandContext,
  title: string,
  preferred: ConfigScope = "global",
): Promise<ConfigScope | undefined> {
  const globalLabel = `全局 (${getConfigFilePath(ctx.cwd, "global")})`;
  const projectLabel = `当前项目 (${getConfigFilePath(ctx.cwd, "project")})`;
  const options = preferred === "project" ? [projectLabel, globalLabel] : [globalLabel, projectLabel];
  const choice = await ctx.ui.select(title, options);
  if (!choice) return undefined;
  return choice === projectLabel ? "project" : "global";
}

async function pickTier(
  ctx: ExtensionCommandContext,
  config: HarnessConfig,
  title: string,
): Promise<string | undefined> {
  const inheritLabel = "inherit（跟随当前主会话模型）";
  const manualLabel = "手动输入档位名...";
  const tierEntries = Object.entries(config.tiers).map(([name, t]) => ({
    name,
    label: `${name} -> ${t.provider}/${t.model}:${t.thinking}`,
  }));
  const options = [inheritLabel, ...tierEntries.map((e) => e.label), manualLabel];
  const choice = await ctx.ui.select(title, options);
  if (!choice) return undefined;
  if (choice === inheritLabel) return "inherit";
  if (choice === manualLabel) {
    const input = await ctx.ui.input("输入档位名称:", "例如: fast");
    if (input === undefined) return undefined;
    const trimmed = input.trim().toLowerCase();
    return trimmed || "inherit";
  }
  const matched = tierEntries.find((e) => e.label === choice);
  return matched?.name;
}

async function pickThinking(
  ctx: ExtensionCommandContext,
  title: string,
  includeInherit: boolean,
): Promise<ThinkingLevel | "inherit" | undefined> {
  const inheritLabel = "沿用档位/主会话默认";
  const options = includeInherit ? [inheritLabel, ...THINKING_LEVELS] : [...THINKING_LEVELS];
  const choice = await ctx.ui.select(title, options);
  if (!choice) return undefined;
  if (includeInherit && choice === inheritLabel) return "inherit";
  return VALID_THINKING.has(choice) ? (choice as ThinkingLevel) : undefined;
}

async function pickToolsPreset(
  ctx: ExtensionCommandContext,
  title: string,
): Promise<string[] | null | undefined> {
  const optDefault = "默认全部工具";
  const optReadonly = "只读工具集 (read, grep, find, ls, bash)";
  const optNoAsk = "禁用交互提问 (-ask_user)";
  const optCustom = "自定义 (逗号分隔)";
  const choice = await ctx.ui.select(title, [optDefault, optReadonly, optNoAsk, optCustom]);
  if (!choice) return undefined;
  if (choice === optDefault) return null;
  if (choice === optReadonly) return [...READONLY_TOOLS_PRESET];
  if (choice === optNoAsk) return [...NO_ASK_USER_PRESET];
  const raw = await ctx.ui.input("输入工具列表（逗号分隔，留空表示默认全部）:", "read,grep,find,ls,bash");
  if (raw === undefined) return undefined;
  const cleaned = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : null;
}

function parseOptionalInt(raw: string, min: number): number | null | "invalid" {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < min) return "invalid";
  return Math.floor(num);
}

interface ModelChoiceRef {
  provider: string;
  model: string;
}

function getScopedModelRefs(ctx: ExtensionCommandContext): ModelChoiceRef[] {
  const scoped = Array.isArray(ctx.scopedModels) ? ctx.scopedModels : [];
  return scoped
    .map((s) => ({ provider: s.model?.provider, model: s.model?.id }))
    .filter((m): m is ModelChoiceRef => Boolean(m.provider && m.model));
}

function getAvailableModelRefs(ctx: ExtensionCommandContext): ModelChoiceRef[] {
  const avail = ctx.modelRegistry?.getAvailable?.() ?? [];
  return avail
    .map((m) => ({ provider: m?.provider, model: m?.id }))
    .filter((m): m is ModelChoiceRef => Boolean(m.provider && m.model));
}

function parseManualModelInput(raw: string): ModelChoiceRef | null {
  const trimmed = raw.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slashIdx).trim();
  const model = trimmed.slice(slashIdx + 1).trim();
  if (!provider || !model) return null;
  return { provider, model };
}

async function pickModelRef(
  ctx: ExtensionCommandContext,
  title: string,
  allowSkip: boolean,
): Promise<ModelChoiceRef | "skip" | undefined> {
  const scopedRefs = getScopedModelRefs(ctx);
  const availRefs = getAvailableModelRefs(ctx);
  let showingAll = scopedRefs.length === 0;

  while (true) {
    const activeRefs = showingAll ? availRefs : scopedRefs;
    const dedup = new Map<string, ModelChoiceRef>();
    for (const ref of activeRefs) {
      dedup.set(`${ref.provider}/${ref.model}`, ref);
    }

    const skipLabel = "跳过（未配置时继承主会话模型）";
    const showAllLabel = "显示全部可用模型";
    const manualLabel = "手动输入 provider/model";

    const options: string[] = [];
    if (allowSkip) options.push(skipLabel);
    const modelKeys = Array.from(dedup.keys());
    options.push(...modelKeys);
    if (!showingAll && availRefs.length > 0) options.push(showAllLabel);
    options.push(manualLabel);

    const choice = await ctx.ui.select(title, options);
    if (!choice) return undefined;
    if (allowSkip && choice === skipLabel) return "skip";
    if (choice === showAllLabel) {
      showingAll = true;
      continue;
    }
    if (choice === manualLabel) {
      const input = await ctx.ui.input("输入模型 (provider/model):", "google/gemini-2.5-flash");
      if (input === undefined) return undefined;
      const parsed = parseManualModelInput(input);
      if (!parsed) {
        ctx.ui.notify("格式无效，请使用 provider/model（例如 google/gemini-2.5-flash）。", "warning");
        continue;
      }
      return parsed;
    }
    const found = dedup.get(choice);
    if (found) return found;
    return undefined;
  }
}

async function selectRoleId(
  ctx: ExtensionCommandContext,
  roleIds: string[],
  title: string,
): Promise<string | undefined> {
  if (roleIds.length === 0) {
    ctx.ui.notify("当前没有可选角色。", "info");
    return undefined;
  }
  return await ctx.ui.select(title, roleIds);
}

async function handleAddRole(
  ctx: ExtensionCommandContext,
  argId: string | undefined,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/roles add 需要在交互式 TUI 中使用，或直接编辑 harness.json。", "warning");
    return;
  }

  const loaded = loadHarnessConfigWithSources(ctx.cwd);
  const scope = await pickScope(ctx, "选择保存新角色的配置范围:");
  if (!scope) return;

  let roleId: string;
  if (argId) {
    try {
      roleId = sanitizeRoleId(argId);
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      return;
    }
  } else {
    const rawId = await ctx.ui.input("输入新角色 ID (a-z0-9_-):", "researcher");
    if (rawId === undefined) return;
    try {
      roleId = sanitizeRoleId(rawId);
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
      return;
    }
  }

  if (roleId in loaded.config.roles) {
    ctx.ui.notify(`角色 "${roleId}" 已存在，请改用 /roles edit ${roleId}。`, "warning");
    return;
  }

  const descriptionInput = await ctx.ui.input("输入角色描述（可选，留空跳过）:", "");
  if (descriptionInput === undefined) return;

  const tier = await pickTier(ctx, loaded.config, `为角色 "${roleId}" 选择模型档位:`);
  if (!tier) return;

  const thinking = await pickThinking(ctx, `为角色 "${roleId}" 选择 thinking 覆盖:`, true);
  if (!thinking) return;

  const writableChoice = await ctx.ui.select(`为角色 "${roleId}" 选择读写权限:`, [
    "只读 (writable: false)",
    "可写 (writable: true)",
  ]);
  if (!writableChoice) return;
  const writable = writableChoice.includes("true");

  const singletonChoice = await ctx.ui.select(`为角色 "${roleId}" 选择并发模式:`, [
    "可并行多开 (singleton: false)",
    "单例复用 (singleton: true)",
  ]);
  if (!singletonChoice) return;
  const singleton = singletonChoice.includes("true");

  const terminalInput = await ctx.ui.input(`输入终端名（默认 ${roleId}）:`, roleId);
  if (terminalInput === undefined) return;
  const terminal = terminalInput.trim() || roleId;

  const placementChoice = await ctx.ui.select(`为角色 "${roleId}" 选择布局方式:`, [
    "split",
    "tab",
    "bg",
  ]);
  if (!placementChoice) return;
  const placement = placementChoice as PlacementMode;

  const tools = await pickToolsPreset(ctx, `为角色 "${roleId}" 选择工具集:`);
  if (tools === undefined) return;

  const turnsInput = await ctx.ui.input("输入轮次预算 maxTurnsHint（可选正整数，留空不限制）:", "");
  if (turnsInput === undefined) return;
  const maxTurnsHint = parseOptionalInt(turnsInput, 1);
  if (maxTurnsHint === "invalid") {
    ctx.ui.notify("maxTurnsHint 须为 >= 1 的整数，已取消创建。", "error");
    return;
  }

  const spec: PartialRoleSpec = {
    tier,
    terminal,
    placement,
    writable,
    singleton,
  };
  if (descriptionInput.trim()) spec.description = descriptionInput.trim();
  if (thinking !== "inherit") spec.thinking = thinking;
  if (tools !== null) spec.tools = tools;
  if (maxTurnsHint !== null) spec.maxTurnsHint = maxTurnsHint;

  const filePath = saveRoleToConfig(ctx.cwd, scope, roleId, spec);
  ctx.ui.notify(
    `已创建角色 "${roleId}" 并写入 ${filePath}（对 herdr_dispatch 立即生效，无需 /reload）。`,
    "info",
  );
}

async function handleEditRole(
  ctx: ExtensionCommandContext,
  argId: string | undefined,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/roles edit 需要在交互式 TUI 中使用，或直接编辑 harness.json。", "warning");
    return;
  }

  const loaded = loadHarnessConfigWithSources(ctx.cwd);
  const roleIds = Object.keys(loaded.config.roles);
  const roleId = argId?.trim() || (await selectRoleId(ctx, roleIds, "选择要编辑的角色:"));
  if (!roleId) return;

  const currentSpec = loaded.config.roles[roleId];
  if (!currentSpec) {
    ctx.ui.notify(`未找到角色 "${roleId}"。`, "warning");
    return;
  }

  const preferredScope: ConfigScope =
    loaded.roleSources[roleId] === "project" ? "project" : "global";
  const scope = await pickScope(ctx, `选择写入角色 "${roleId}" 修改的配置范围:`, preferredScope);
  if (!scope) return;

  const draft: RoleSpec = cloneRoleSpec(currentSpec);
  const dirty: PartialRoleSpec = {};

  while (true) {
    const labelSave = "保存并写入配置";
    const labelDesc = `描述: ${draft.description ?? "(无)"}`;
    const labelTier = `模型档位 (tier): ${draft.tier ?? "inherit"}`;
    const labelThinking = `Thinking 覆盖: ${draft.thinking ?? "(默认)"}`;
    const labelWritable = `读写权限: ${draft.writable ? "writable" : "readonly"}`;
    const labelSingleton = `单例模式: ${draft.singleton ? "singleton" : "parallel"}`;
    const labelTerminal = `终端名: ${draft.terminal}`;
    const labelPlacement = `布局方式: ${draft.placement}`;
    const labelTools = `工具权限: ${draft.tools && draft.tools.length > 0 ? draft.tools.join(", ") : "(默认全部)"}`;
    const labelTurns = `轮次预算 (maxTurnsHint): ${draft.maxTurnsHint ?? "(不限制)"}`;
    const labelTimeout = `超时 (waitTimeout): ${draft.waitTimeout !== undefined ? `${draft.waitTimeout}s` : "(默认)"}`;
    const labelAutoClose = `完工自动关窗 (autoCloseOnDone): ${draft.autoCloseOnDone !== undefined ? String(draft.autoCloseOnDone) : "(沿用全局)"}`;
    const labelKeepIdle = `空闲保活复用 (keepIdleSeconds): ${draft.keepIdleSeconds !== undefined ? `${draft.keepIdleSeconds}s` : "(关闭)"}`;
    const labelPrompt = `提示词文件 (prompt): ${draft.prompt ?? "(无)"}`;
    const labelGit = `允许 git 提交 (allowGitCommit): ${Boolean(draft.allowGitCommit)}`;
    const labelNested = `允许嵌套派发 (allowNestedDispatch): ${Boolean(draft.allowNestedDispatch)}`;
    const labelRuntime = `运行引擎 (runtime): ${draft.runtime ?? "auto"}`;
    const labelIsolation = `写入隔离 (isolation): ${draft.isolation ?? (draft.writable ? "overlay" : "none")}`;
    const labelVerify = `验证门禁 (verify): ${draft.verify && draft.verify.length > 0 ? draft.verify.join(" && ") : "(无)"}`;
    const labelMaxRepair = `修复重试轮数 (maxRepairTurns): ${draft.maxRepairTurns !== undefined ? draft.maxRepairTurns : "(默认 2)"}`;
    const labelInprocExt = `进程内扩展 (inprocExtensions): ${draft.inprocExtensions && draft.inprocExtensions.length > 0 ? draft.inprocExtensions.join(", ") : "(无)"}`;
    const labelCancel = "取消";

    const choice = await ctx.ui.select(`编辑角色 "${roleId}" [${scope}]`, [
      labelSave,
      labelDesc,
      labelTier,
      labelThinking,
      labelWritable,
      labelSingleton,
      labelTerminal,
      labelPlacement,
      labelTools,
      labelTurns,
      labelTimeout,
      labelAutoClose,
      labelKeepIdle,
      labelPrompt,
      labelGit,
      labelNested,
      labelRuntime,
      labelIsolation,
      labelVerify,
      labelMaxRepair,
      labelInprocExt,
      labelCancel,
    ]);

    if (!choice || choice === labelCancel) {
      ctx.ui.notify(`已取消编辑角色 "${roleId}"。`, "info");
      return;
    }

    if (choice === labelSave) {
      if (Object.keys(dirty).length === 0) {
        ctx.ui.notify(`角色 "${roleId}" 未做任何修改。`, "info");
        return;
      }
      const filePath = saveRoleToConfig(ctx.cwd, scope, roleId, dirty);
      ctx.ui.notify(
        `已保存角色 "${roleId}" 修改至 ${filePath}（对 herdr_dispatch 立即生效，无需 /reload）。`,
        "info",
      );
      return;
    }

    if (choice === labelDesc) {
      const val = await ctx.ui.input("输入角色描述（留空清空）:", draft.description ?? "");
      if (val !== undefined) {
        const trimmed = val.trim();
        draft.description = trimmed || undefined;
        dirty.description = trimmed || null;
      }
    } else if (choice === labelTier) {
      const val = await pickTier(ctx, loaded.config, `为 "${roleId}" 选择模型档位:`);
      if (val !== undefined) {
        draft.tier = val;
        dirty.tier = val;
      }
    } else if (choice === labelThinking) {
      const val = await pickThinking(ctx, `为 "${roleId}" 选择 thinking 覆盖:`, true);
      if (val !== undefined) {
        if (val === "inherit") {
          draft.thinking = undefined;
          dirty.thinking = null;
        } else {
          draft.thinking = val;
          dirty.thinking = val;
        }
      }
    } else if (choice === labelWritable) {
      const val = await ctx.ui.select(`为 "${roleId}" 选择读写权限:`, [
        "只读 (writable: false)",
        "可写 (writable: true)",
      ]);
      if (val) {
        const writable = val.includes("true");
        draft.writable = writable;
        dirty.writable = writable;
      }
    } else if (choice === labelSingleton) {
      const val = await ctx.ui.select(`为 "${roleId}" 选择并发模式:`, [
        "可并行多开 (singleton: false)",
        "单例复用 (singleton: true)",
      ]);
      if (val) {
        const singleton = val.includes("true");
        draft.singleton = singleton;
        dirty.singleton = singleton;
      }
    } else if (choice === labelTerminal) {
      const val = await ctx.ui.input("输入终端名:", draft.terminal);
      if (val !== undefined && val.trim()) {
        draft.terminal = val.trim();
        dirty.terminal = val.trim();
      }
    } else if (choice === labelPlacement) {
      const val = await ctx.ui.select(`为 "${roleId}" 选择布局方式:`, ["split", "tab", "bg"]);
      if (val) {
        draft.placement = val as PlacementMode;
        dirty.placement = val as PlacementMode;
      }
    } else if (choice === labelTools) {
      const val = await pickToolsPreset(ctx, `为 "${roleId}" 选择工具集:`);
      if (val !== undefined) {
        draft.tools = val ?? undefined;
        dirty.tools = val;
      }
    } else if (choice === labelTurns) {
      const val = await ctx.ui.input(
        "输入轮次预算 maxTurnsHint（正整数，留空清空）:",
        draft.maxTurnsHint !== undefined ? String(draft.maxTurnsHint) : "",
      );
      if (val !== undefined) {
        const parsed = parseOptionalInt(val, 1);
        if (parsed === "invalid") {
          ctx.ui.notify("maxTurnsHint 须为 >= 1 的整数。", "warning");
        } else {
          draft.maxTurnsHint = parsed ?? undefined;
          dirty.maxTurnsHint = parsed;
        }
      }
    } else if (choice === labelTimeout) {
      const val = await ctx.ui.input(
        "输入等待超时 waitTimeout（>= 10 秒，留空清空）:",
        draft.waitTimeout !== undefined ? String(draft.waitTimeout) : "",
      );
      if (val !== undefined) {
        const parsed = parseOptionalInt(val, 10);
        if (parsed === "invalid") {
          ctx.ui.notify("waitTimeout 须为 >= 10 的整数。", "warning");
        } else {
          draft.waitTimeout = parsed ?? undefined;
          dirty.waitTimeout = parsed;
        }
      }
    } else if (choice === labelAutoClose) {
      const optInherit = `沿用全局默认 (${loaded.config.layout.autoCloseOnDone})`;
      const optTrue = "true（任务结束后立即关闭窗格）";
      const optFalse = "false（任务结束后保留空闲窗格供复用）";
      const val = await ctx.ui.select(`为 "${roleId}" 选择完工自动关窗策略:`, [
        optInherit,
        optTrue,
        optFalse,
      ]);
      if (val) {
        if (val === optInherit) {
          draft.autoCloseOnDone = undefined;
          dirty.autoCloseOnDone = null;
        } else {
          const flag = val === optTrue;
          draft.autoCloseOnDone = flag;
          dirty.autoCloseOnDone = flag;
        }
      }
    } else if (choice === labelKeepIdle) {
      const val = await ctx.ui.input(
        "输入空闲保活秒数 keepIdleSeconds（正整数如 180 表示保留 3 分钟供热复用，留空或 0 关闭）:",
        draft.keepIdleSeconds !== undefined ? String(draft.keepIdleSeconds) : "",
      );
      if (val !== undefined) {
        const trimmed = val.trim();
        if (!trimmed || trimmed === "0") {
          draft.keepIdleSeconds = undefined;
          dirty.keepIdleSeconds = null;
        } else {
          const parsed = parseOptionalInt(trimmed, 1);
          if (parsed === "invalid") {
            ctx.ui.notify("keepIdleSeconds 须为 >= 1 的整数（或留空/0 关闭）。", "warning");
          } else {
            draft.keepIdleSeconds = parsed ?? undefined;
            dirty.keepIdleSeconds = parsed;
          }
        }
      }
    } else if (choice === labelPrompt) {
      const val = await ctx.ui.input("输入提示词文件路径（留空清空）:", draft.prompt ?? "");
      if (val !== undefined) {
        const trimmed = val.trim();
        draft.prompt = trimmed || undefined;
        dirty.prompt = trimmed || null;
      }
    } else if (choice === labelGit) {
      const val = await ctx.ui.select("允许子角色执行 git commit/push？", ["false", "true"]);
      if (val) {
        const flag = val === "true";
        draft.allowGitCommit = flag;
        dirty.allowGitCommit = flag;
      }
    } else if (choice === labelNested) {
      const val = await ctx.ui.select("允许子角色嵌套派发子终端？", ["false", "true"]);
      if (val) {
        const flag = val === "true";
        draft.allowNestedDispatch = flag;
        dirty.allowNestedDispatch = flag;
      }
    } else if (choice === labelRuntime) {
      const optDefault = "沿用默认 (auto)";
      const val = await ctx.ui.select(`为 "${roleId}" 选择运行引擎 (runtime):`, [
        optDefault,
        "auto",
        "inproc",
        "pty",
      ]);
      if (val) {
        if (val === optDefault) {
          draft.runtime = undefined;
          dirty.runtime = null;
        } else {
          draft.runtime = val as WorkerRuntimeMode;
          dirty.runtime = val as WorkerRuntimeMode;
        }
      }
    } else if (choice === labelIsolation) {
      const optDefault = "沿用默认";
      const val = await ctx.ui.select(`为 "${roleId}" 选择写入隔离 (isolation):`, [
        optDefault,
        "overlay",
        "none",
      ]);
      if (val) {
        if (val === optDefault) {
          draft.isolation = undefined;
          dirty.isolation = null;
        } else {
          draft.isolation = val as IsolationMode;
          dirty.isolation = val as IsolationMode;
        }
      }
    } else if (choice === labelVerify) {
      const val = await ctx.ui.input(
        "输入验证门禁命令（多个命令用 ;; 或换行分隔，留空清空）:",
        draft.verify && draft.verify.length > 0 ? draft.verify.join(" ;; ") : "",
      );
      if (val !== undefined) {
        const cmds = val
          .split(/;;|\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (cmds.length === 0) {
          draft.verify = undefined;
          dirty.verify = null;
        } else {
          draft.verify = cmds;
          dirty.verify = cmds;
        }
      }
    } else if (choice === labelMaxRepair) {
      const val = await ctx.ui.input(
        "输入验证失败自动修复重试轮数 maxRepairTurns（>= 0 的整数，0 表示不自动修复，留空恢复默认）:",
        draft.maxRepairTurns !== undefined ? String(draft.maxRepairTurns) : "",
      );
      if (val !== undefined) {
        const parsed = parseOptionalInt(val, 0);
        if (parsed === "invalid") {
          ctx.ui.notify("maxRepairTurns 须为 >= 0 的整数。", "warning");
        } else {
          draft.maxRepairTurns = parsed ?? undefined;
          dirty.maxRepairTurns = parsed;
        }
      }
    } else if (choice === labelInprocExt) {
      const val = await ctx.ui.input(
        "输入进程内扩展路径列表（逗号分隔，留空清空）:",
        draft.inprocExtensions && draft.inprocExtensions.length > 0
          ? draft.inprocExtensions.join(", ")
          : "",
      );
      if (val !== undefined) {
        const exts = val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (exts.length === 0) {
          draft.inprocExtensions = undefined;
          dirty.inprocExtensions = null;
        } else {
          draft.inprocExtensions = exts;
          dirty.inprocExtensions = exts;
        }
      }
    }
  }
}

async function handleRemoveRole(
  ctx: ExtensionCommandContext,
  argId: string | undefined,
): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/roles remove 需要在交互式 TUI 中使用，或直接编辑 harness.json。", "warning");
    return;
  }

  const loaded = loadHarnessConfigWithSources(ctx.cwd);
  const targetId = argId?.trim();
  if (targetId) {
    const inActive = Object.prototype.hasOwnProperty.call(loaded.config.roles, targetId);
    const inGlobalRaw =
      loaded.hasGlobalFile &&
      Object.prototype.hasOwnProperty.call(readRawHarnessFile(loaded.globalFile).roles ?? {}, targetId);
    const inProjectRaw =
      loaded.hasProjectFile &&
      Object.prototype.hasOwnProperty.call(readRawHarnessFile(loaded.projectFile).roles ?? {}, targetId);
    if (!inActive && !inGlobalRaw && !inProjectRaw) {
      ctx.ui.notify(`未找到角色 "${targetId}"。`, "warning");
      return;
    }
  }
  const roleId =
    targetId || (await selectRoleId(ctx, Object.keys(loaded.config.roles), "选择要删除/屏蔽的角色:"));
  if (!roleId) return;

  const preferredScope: ConfigScope =
    loaded.roleSources[roleId] === "project" ? "project" : "global";
  const scope = await pickScope(ctx, `选择从哪个配置范围删除/屏蔽角色 "${roleId}":`, preferredScope);
  if (!scope) return;

  const ok = await ctx.ui.confirm(
    "确认删除角色",
    `确定要在 ${scope} 配置中删除/屏蔽角色 "${roleId}" 吗？`,
  );
  if (!ok) return;

  const result = removeRoleFromConfig(ctx.cwd, scope, roleId);
  if (result.action === "deleted") {
    ctx.ui.notify(`已从 ${result.filePath} 删除角色 "${roleId}"。`, "info");
  } else if (result.action === "masked") {
    ctx.ui.notify(
      `已在 ${result.filePath} 中屏蔽角色 "${roleId}"（写入 null）。如需恢复请执行 /roles reset ${roleId}。`,
      "info",
    );
  } else {
    ctx.ui.notify(`${result.filePath} 中未找到角色 "${roleId}"，无需操作。`, "info");
  }
}

async function handleResetRole(
  ctx: ExtensionCommandContext,
  argId: string | undefined,
): Promise<void> {
  const overrides = getOverrideRoleIds(ctx.cwd);
  if (overrides.allIds.length === 0) {
    ctx.ui.notify("当前全部角色均为内置默认，无任何自定义覆盖或屏蔽项。", "info");
    return;
  }

  let roleId = argId?.trim();
  if (!roleId) {
    if (!ctx.hasUI) {
      ctx.ui.notify(`用法: /roles reset <id>（可恢复: ${overrides.allIds.join(", ")}）`, "warning");
      return;
    }
    roleId = await ctx.ui.select("选择要恢复/清除覆盖的角色:", overrides.allIds);
    if (!roleId) return;
  }

  const inGlobal = overrides.globalOverrides.has(roleId);
  const inProject = overrides.projectOverrides.has(roleId);
  if (!inGlobal && !inProject) {
    ctx.ui.notify(`角色 "${roleId}" 在全局或项目配置中没有任何覆盖或屏蔽记录。`, "info");
    return;
  }

  let scope: ConfigScope;
  if (inGlobal && inProject) {
    if (!ctx.hasUI) {
      scope = "project";
    } else {
      const picked = await pickScope(
        ctx,
        `角色 "${roleId}" 在两层配置中均有覆盖，选择要恢复的范围:`,
        "project",
      );
      if (!picked) return;
      scope = picked;
    }
  } else {
    scope = inProject ? "project" : "global";
  }

  const res = restoreRoleInConfig(ctx.cwd, scope, roleId);
  if (res.restored) {
    ctx.ui.notify(`已从 ${res.filePath} 清除 "${roleId}" 的覆盖/屏蔽并恢复默认。`, "info");
  } else {
    ctx.ui.notify(`${res.filePath} 中未找到 "${roleId}" 的覆盖记录。`, "info");
  }
}

async function handleTiers(ctx: ExtensionCommandContext): Promise<void> {
  const loaded = loadHarnessConfigWithSources(ctx.cwd);
  ctx.ui.notify(formatTiersList(loaded), "info");
  if (!ctx.hasUI) return;

  while (true) {
    const optUpsert = "新增 / 修改档位";
    const optDelete = "删除档位";
    const optExit = "退出";
    const action = await ctx.ui.select("管理模型档位 (tiers):", [optUpsert, optDelete, optExit]);
    if (!action || action === optExit) return;

    if (action === optUpsert) {
      const latest = loadHarnessConfigWithSources(ctx.cwd);
      const customLabel = "自定义档位名...";
      const suggested = Array.from(
        new Set([...RECOMMENDED_TIERS.map((t) => t.name), ...Object.keys(latest.config.tiers)]),
      );
      const pickedName = await ctx.ui.select("选择要新增/修改的档位名:", [...suggested, customLabel]);
      if (!pickedName) continue;

      let tierName = pickedName;
      if (pickedName === customLabel) {
        const input = await ctx.ui.input("输入档位名:", "fast");
        if (input === undefined || !input.trim()) continue;
        tierName = input.trim().toLowerCase();
      }

      const modelRef = await pickModelRef(ctx, `为档位 "${tierName}" 选择模型:`, false);
      if (!modelRef || modelRef === "skip") continue;

      const thinking = await pickThinking(ctx, `为档位 "${tierName}" 选择默认 thinking:`, false);
      if (!thinking || thinking === "inherit") continue;

      const scope = await pickScope(ctx, `选择保存档位 "${tierName}" 的配置范围:`);
      if (!scope) continue;

      const filePath = saveTierToConfig(ctx.cwd, scope, tierName, {
        provider: modelRef.provider,
        model: modelRef.model,
        thinking,
      });
      ctx.ui.notify(
        `已保存档位 "${tierName}" -> ${modelRef.provider}/${modelRef.model}:${thinking} 至 ${filePath}。`,
        "info",
      );
    } else if (action === optDelete) {
      const latest = loadHarnessConfigWithSources(ctx.cwd);
      const tierNames = Object.keys(latest.config.tiers);
      if (tierNames.length === 0) {
        ctx.ui.notify("当前没有可删除的档位。", "info");
        continue;
      }
      const tierName = await ctx.ui.select("选择要删除的档位:", tierNames);
      if (!tierName) continue;
      if (latest.tierSources[tierName] === "env") {
        const envKey = `PI_HARNESS_TIER_${tierName.toUpperCase()}`;
        ctx.ui.notify(
          `档位 "${tierName}" 来自环境变量 ${envKey}，无法通过配置文件删除（如需清除请取消对应环境变量）。`,
          "warning",
        );
        continue;
      }
      const preferred: ConfigScope =
        latest.tierSources[tierName] === "project" ? "project" : "global";
      const scope = await pickScope(ctx, `选择从哪个配置范围删除档位 "${tierName}":`, preferred);
      if (!scope) continue;
      const confirmed = await ctx.ui.confirm(
        "确认删除档位",
        `确定要在 ${scope} 配置中删除/屏蔽档位 "${tierName}" 吗？`,
      );
      if (!confirmed) continue;
      const filePath = saveTierToConfig(ctx.cwd, scope, tierName, null);
      ctx.ui.notify(`已更新 ${filePath}（档位 "${tierName}" 已移除/屏蔽）。`, "info");
    }
  }
}

async function handleInit(
  ctx: ExtensionCommandContext,
  argScope: string | undefined,
): Promise<void> {
  let scope: ConfigScope | undefined;
  const normalizedArg = argScope?.trim().toLowerCase();
  if (normalizedArg === "global" || normalizedArg === "project") {
    scope = normalizedArg;
  } else if (normalizedArg) {
    ctx.ui.notify("用法: /roles init [global|project]", "warning");
    return;
  } else if (ctx.hasUI) {
    scope = await pickScope(ctx, "选择初始化 harness.json 的范围:", "global");
    if (!scope) return;
  } else {
    scope = "global";
  }

  if (!ctx.hasUI) {
    ctx.ui.notify(
      `当前无交互式 UI，无法向导初始化 ${getConfigFilePath(ctx.cwd, scope)}。请在 TUI 中运行 /roles init 或复制 harness.example.json。`,
      "warning",
    );
    return;
  }

  const newTiers: Record<string, { provider: string; model: string; thinking: ThinkingLevel }> = {};
  for (const rec of RECOMMENDED_TIERS) {
    const modelRef = await pickModelRef(
      ctx,
      `[${rec.name}] ${rec.hint} — 选择模型:`,
      true,
    );
    if (!modelRef) {
      ctx.ui.notify("已取消初始化，未写入配置。", "info");
      return;
    }
    if (modelRef === "skip") continue;

    const thinking = await pickThinking(
      ctx,
      `[${rec.name}] 选择默认 thinking（推荐 ${rec.defaultThinking}）:`,
      false,
    );
    if (!thinking || thinking === "inherit") {
      ctx.ui.notify("已取消初始化，未写入配置。", "info");
      return;
    }
    newTiers[rec.name] = {
      provider: modelRef.provider,
      model: modelRef.model,
      thinking,
    };
  }

  const optKeepBuiltin = "保持使用内置预设（推荐，配置更精简）";
  const optCopyBuiltin = "将内置角色拷贝到配置以便自定义";
  const rolesMode = await ctx.ui.select("如何处理内置 3 个预设角色？", [
    optKeepBuiltin,
    optCopyBuiltin,
  ]);
  if (!rolesMode) {
    ctx.ui.notify("已取消初始化，未写入配置。", "info");
    return;
  }

  const filePath = getConfigFilePath(ctx.cwd, scope);
  const raw = readRawHarnessFile(filePath);
  if (Object.keys(newTiers).length > 0) {
    raw.tiers = { ...(raw.tiers ?? {}), ...newTiers };
  }
  if (rolesMode === optCopyBuiltin) {
    raw.roles = { ...cloneBuiltinRoles(), ...(raw.roles ?? {}) };
  }
  writeRawHarnessFile(filePath, raw);

  const configuredTiers = Object.keys(newTiers);
  const tierMsg =
    configuredTiers.length > 0
      ? `已写入档位: ${configuredTiers.join(", ")}`
      : "未配置具体档位（内置角色将自动继承主会话模型）";
  const roleMsg =
    rolesMode === optCopyBuiltin ? "并已拷贝内置角色到配置" : "保持使用包内内置角色";
  ctx.ui.notify(`初始化完成：${filePath}\n${tierMsg}，${roleMsg}。`, "info");
}

export function registerRolesCommand(pi: ExtensionAPI): void {
  pi.registerCommand("roles", {
    description:
      "管理子 Agent 角色与模型档位：/roles [list | show <id> | add [id] | edit [id] | remove [id] | reset [id] | tiers | init [global|project]]",
    getArgumentCompletions: (prefix) => getRolesArgumentCompletions(prefix, process.cwd()),
    handler: async (rawArgs, ctx) => {
      const parts = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "list").toLowerCase();
      const arg = parts[1];

      try {
        if (action === "list" || action === "ls") {
          const loaded = loadHarnessConfigWithSources(ctx.cwd);
          const text = formatRolesList(loaded, toParentModelRef(ctx), getParentThinking(pi, ctx));
          ctx.ui.notify(text, "info");
          return;
        }

        if (action === "show") {
          const loaded = loadHarnessConfigWithSources(ctx.cwd);
          let targetId: string | undefined = arg?.trim();
          if (!targetId) {
            if (!ctx.hasUI) {
              ctx.ui.notify("用法: /roles show <id>", "warning");
              return;
            }
            targetId = await selectRoleId(ctx, Object.keys(loaded.config.roles), "选择要查看的角色:");
            if (!targetId) return;
          }
          const detail = formatRoleDetail(
            targetId,
            loaded,
            toParentModelRef(ctx),
            getParentThinking(pi, ctx),
          );
          if (!detail) {
            ctx.ui.notify(`未找到角色 "${targetId}"。`, "warning");
            return;
          }
          ctx.ui.notify(detail, "info");
          return;
        }

        if (action === "add" || action === "new" || action === "create") {
          await handleAddRole(ctx, arg);
          return;
        }

        if (action === "edit") {
          await handleEditRole(ctx, arg);
          return;
        }

        if (action === "remove" || action === "rm" || action === "delete" || action === "disable") {
          await handleRemoveRole(ctx, arg);
          return;
        }

        if (action === "reset" || action === "restore") {
          await handleResetRole(ctx, arg);
          return;
        }

        if (action === "tiers" || action === "tier") {
          await handleTiers(ctx);
          return;
        }

        if (action === "init") {
          await handleInit(ctx, arg);
          return;
        }

        ctx.ui.notify(
          "未知子命令。用法: /roles [list | show <id> | add [id] | edit [id] | remove [id] | reset [id] | tiers | init [global|project]]",
          "warning",
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`/roles ${action}: ${msg}`, "error");
      }
    },
  });
}
