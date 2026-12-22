/**
 * pair-mode 工具策略。
 *
 * 主管就是当前顶层会话模型：使用 DSH 自带的模型选择框切换，插件不再单独配置主管。
 * 执行模型由插件配置（输入框下方的“执行”下拉框 / 插件配置页）决定。
 * 纯函数：返回 undefined 表示放行，返回字符串表示拒绝原因（会作为工具错误回给模型）。
 *
 * 角色判定：
 * - 顶层会话就是主管：只允许 workflow / ask_user_question / read_report
 *   （启用报告通道时）以及加载 pair-mode 技能。
 * - 受委派的子代理命中执行路由 → 执行层，可用全部执行工具，但不得再派生
 *   下级（无递归）。
 * - 受委派的子代理不是执行模型 → 拒绝所有工具，避免主管或其他模型被当成执行者。
 * - 例外：沿 parentSession 找到的顶层主管 provider 为 deepseek-account 时，
 *   等同插件关闭，所有工具一律放行（主管与其派生子代理均不受限）。
 */

/** 只有主管可以使用的工具；其余执行类工具一律拒绝。 */
export const SUPERVISOR_ALLOWED_TOOLS = new Set(["workflow", "ask_user_question", "read_report"]);

/** 专用报告读取工具名；不暴露路径、glob、grep 或命令。 */
export const REPORT_READ_TOOL = "read_report";

/** 派生子代理的工具；执行层（子代理）不得再调用，避免递归。 */
export const DELEGATION_TOOLS = new Set(["workflow", "subagent", "subagent_fork"]);

/** 默认执行路由。 */
export const DEFAULT_EXECUTOR_PROVIDER = "deepseek-account";
export const DEFAULT_EXECUTOR_MODEL = "deepseek-flash";

/** 顶层主管为这个 provider 时视为插件关闭（大小写不敏感）。 */
export const PASS_THROUGH_PROVIDER = "deepseek-account";

/** 兼容旧版导出；新代码请使用 resolvePairConfig() 获取实际路由。 */
export const EXECUTOR_PROVIDER = DEFAULT_EXECUTOR_PROVIDER;
export const EXECUTOR_MODEL = DEFAULT_EXECUTOR_MODEL;

const GPT_PROVIDER = "openai-codex";
const MAX_PARENT_DEPTH = 32;

function asText(value) {
  return typeof value === "string" ? value : "";
}

function unwrapVolatile(value) {
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    return value.get();
  }
  return value;
}

function pick(value, fallback) {
  const raw = unwrapVolatile(value);
  if (typeof raw !== "string") return fallback;
  const text = raw.trim();
  return text.length > 0 ? text : fallback;
}

/**
 * 从插件配置解析执行路由；主管路由由当前顶层会话模型决定。
 * 兼容 loader 注入的 Volatile 引用（每次 .get() 取当前值）和普通字符串。
 * @param {{executorProvider?: unknown, executorModel?: unknown} | undefined} config
 * @returns {{executor: {provider: string, model: string}}}
 */
export function resolvePairConfig(config) {
  return {
    executor: {
      provider: pick(config?.executorProvider, DEFAULT_EXECUTOR_PROVIDER),
      model: pick(config?.executorModel, DEFAULT_EXECUTOR_MODEL),
    },
  };
}

/** 解析后的默认路由，供未传配置的调用方和单测使用。 */
export const DEFAULT_PAIR = Object.freeze({
  executor: Object.freeze({
    provider: DEFAULT_EXECUTOR_PROVIDER,
    model: DEFAULT_EXECUTOR_MODEL,
  }),
});

/**
 * 比较会话路由与目标路由。
 * @param {{provider?: unknown, model?: unknown} | undefined} route
 * @param {{provider?: unknown, model?: unknown} | undefined} target
 * @returns {"exact" | "provider" | undefined} 精确匹配、仅 provider 匹配、不匹配。
 */
export function routeMatch(route, target) {
  const provider = asText(route?.provider).toLowerCase();
  const model = asText(route?.model).toLowerCase();
  const targetProvider = asText(target?.provider).toLowerCase();
  const targetModel = asText(target?.model).toLowerCase();
  if (!provider || !targetProvider || provider !== targetProvider) return undefined;
  if (!targetModel) return "provider";
  if (!model) return undefined;
  return model === targetModel ? "exact" : undefined;
}

/**
 * 会话路由是否命中执行配置。
 * @param {{provider?: unknown, model?: unknown} | undefined} route
 * @param {ReturnType<typeof resolvePairConfig>} [pair]
 */
export function isExecutorRoute(route, pair = DEFAULT_PAIR) {
  return routeMatch(route, pair.executor) !== undefined;
}

/**
 * 当前执行该工具的 Agent 走的是不是 GPT 路由（仅保留给旧调用方）。
 * @param {{provider?: unknown, model?: unknown} | undefined} route
 * @returns {boolean}
 */
export function isGptRoute(route) {
  const provider = asText(route?.provider).toLowerCase();
  const model = asText(route?.model).toLowerCase();
  if (provider === GPT_PROVIDER) return true;
  if (model.startsWith("gpt-") || model.startsWith("gpt_")) return true;
  if (provider === "openai" && model.startsWith("gpt")) return true;
  return false;
}

/**
 * 取 Agent 当前实际路由。优先用会话最近一次请求头（模型切换后最准），
 * 再退回 Agent 选项（首轮请求头尚未落盘时）。
 * @param {any} agent
 * @returns {{provider?: string, model?: string}}
 */
export function agentRoute(agent) {
  let header;
  try {
    header = agent?.session?.requestHeader?.()?.config;
  } catch {
    header = undefined;
  }
  const options = agent?.options;
  return {
    provider: asText(header?.provider) || asText(options?.provider) || undefined,
    model: asText(header?.model) || asText(options?.model) || undefined,
  };
}

/**
 * 是否是受委派的子代理会话（workflow/subagent 派生）。
 * 只看 durable header 的 origin/delegationDepth；不把用户手动 fork 当成子代理。
 * @param {any} agent
 * @returns {boolean}
 */
export function isDelegated(agent) {
  return isDelegatedHeader(headerOf(agent));
}

function headerOf(agent) {
  const header = agent?.session?.header;
  return header !== null && typeof header === "object" ? header : undefined;
}

function isDelegatedHeader(header) {
  if (!header || typeof header !== "object") return false;
  if (header.origin === "subagent") return true;
  return typeof header.delegationDepth === "number" && header.delegationDepth > 0;
}

/**
 * 沿会话 header 的 parentSession 向上找到顶层主管 Agent。
 * 找不到父会话、父会话缺失、出现循环或超过深度上限时返回 undefined，
 * 调用方应退回原有严格规则。
 * @param {any} agent
 * @param {((id: string) => any) | undefined} lookupAgent
 * @returns {any | undefined}
 */
export function findTopLevelAgent(agent, lookupAgent) {
  if (!agent) return undefined;
  if (!isDelegated(agent)) return agent;
  const seen = new Set();
  let current = agent;
  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
    if (!current) return undefined;
    const id = asText(current?.id) || asText(current?.session?.id);
    if (id) {
      if (seen.has(id)) return undefined;
      seen.add(id);
    }
    const header = headerOf(current);
    if (!isDelegatedHeader(header)) return current;
    const parentId = asText(header.parentSession);
    if (!parentId || typeof lookupAgent !== "function") return undefined;
    let parent;
    try {
      parent = lookupAgent(parentId);
    } catch {
      return undefined;
    }
    if (!parent) return undefined;
    current = parent;
  }
  return undefined;
}

/**
 * 顶层主管的 provider 是否为 deepseek-account（即插件对此会话关闭）。
 * 只看沿 parentSession 找到的顶层主管路由，不用子代理自己的 provider 代替。
 * @param {any} agent
 * @param {((id: string) => any) | undefined} lookupAgent
 * @returns {boolean}
 */
export function isPassThroughSession(agent, lookupAgent) {
  const top = findTopLevelAgent(agent, lookupAgent);
  if (!top) return false;
  const route = agentRoute(top);
  return asText(route.provider).toLowerCase() === PASS_THROUGH_PROVIDER.toLowerCase();
}

function routeLabel(route) {
  const provider = asText(route?.provider) || "?";
  const model = asText(route?.model);
  return model ? `${provider}/${model}` : `${provider}/*`;
}

function executorLabel(pair) {
  return routeLabel(pair.executor);
}

function denySupervisorTool(name, pair, route) {
  return `pair-mode 主管（${routeLabel(route)}）不能执行工具「${name}」：检索、读文件/PDF、网页抓取、读代码、改文件、跑命令都必须委派。报告只能通过专用 read_report(handle) 分页阅读，不能给路径或列目录。请改用 workflow，并在 agent(...) 中显式指定 { provider: "${pair.executor.provider}", model: "${pair.executor.model}" }。纯推理、解释和方案讨论可以直接回答。`;
}

function denySupervisorSkill(name, pair, route) {
  return `pair-mode 主管（${routeLabel(route)}）只允许加载 pair-mode 技能；「${name}」属于执行层技能，请委派执行模型（${executorLabel(pair)}）加载和使用。`;
}

function denyNotExecutor(name, pair, route) {
  return `pair-mode：当前委派子代理（${routeLabel(route)}）不是配置的执行模型（${executorLabel(pair)}），不能执行工具「${name}」。请通过 workflow 显式委派给执行模型。`;
}

function denyRecursion(name) {
  return `pair-mode：执行模型不得再派生下级（无递归），工具「${name}」已拒绝。请直接用工具完成当前任务，把结果写进简报。`;
}

function denyWorkflowTarget(pair) {
  return `pair-mode：workflow 脚本里出现了 agent(...)，但没有显式写出 { provider: "${pair.executor.provider}", model: "${pair.executor.model}" }。省略目标会静默继承主管路由，因此拒绝执行。请把每个 agent(...) 的目标模型补全为字符串字面量后重试。`;
}

/**
 * workflow 脚本的目标检查（文本级启发式）：只要脚本里有 agent(...)，
 * 就必须同时出现执行 provider 与 model 的字面量。
 * @param {unknown} script
 * @param {ReturnType<typeof resolvePairConfig>} [pair]
 * @returns {string | undefined} 拒绝原因；undefined 表示通过。
 */
export function workflowTargetProblem(script, pair = DEFAULT_PAIR) {
  if (typeof script !== "string") return undefined;
  if (!/\bagent\s*\(/.test(script)) return undefined;
  const { provider, model } = pair.executor;
  if (!provider) return denyWorkflowTarget(pair);
  if (!script.includes(provider)) return denyWorkflowTarget(pair);
  if (model && !script.includes(model)) return denyWorkflowTarget(pair);
  return undefined;
}

/**
 * 单调 guard 的决策函数。
 * @param {{name?: unknown, arguments?: any, agent?: any} | undefined} exec
 * @param {ReturnType<typeof resolvePairConfig>} [pair]
 * @param {{lookupAgent?: (id: string) => any} | ((id: string) => any)} [options]
 * @returns {string | undefined} 拒绝原因；undefined 表示放行。
 */
export function decide(exec, pair = DEFAULT_PAIR, options = undefined) {
  const name = asText(exec?.name);
  if (name.length === 0) return undefined;
  const agent = exec?.agent;
  // 无 Agent 的宿主/直调（标题生成、后台维护等）不受影响。
  if (!agent) return undefined;

  const lookupAgent = typeof options === "function" ? options : options?.lookupAgent;
  // 顶层主管为 deepseek-account 时等同插件关闭：所有工具直接放行，
  // 包括主管自身、其派生子代理以及 workflow/subagent 等。
  if (isPassThroughSession(agent, lookupAgent)) return undefined;

  const route = agentRoute(agent);
  const delegated = isDelegated(agent);

  if (delegated) {
    if (routeMatch(route, pair.executor)) {
      return DELEGATION_TOOLS.has(name) ? denyRecursion(name) : undefined;
    }
    return denyNotExecutor(name, pair, route);
  }

  // 顶层会话 = 主管（由 DSH 自带模型选择框切换）。
  if (name === "workflow") return workflowTargetProblem(exec?.arguments?.script, pair);
  if (name === "ask_user_question") return undefined;
  if (name === REPORT_READ_TOOL) return undefined;
  if (name === "skill" && exec?.arguments?.name === "pair-mode") return undefined;
  if (name === "skill") return denySupervisorSkill(asText(exec?.arguments?.name) || "?", pair, route);
  return denySupervisorTool(name, pair, route);
}
