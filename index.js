/**
 * dsh-pair-models — 双模型主管/执行。
 *
 * 注册双模型技能、会话用量投影，以及主管（当前顶层会话模型，由 DSH 自带
 * 模型选择框切换）的运行时工具限制：
 * - 规则层：pair-mode 技能 + ~/.dsh/AGENTS.md
 * - 运行时强制：ctx.tools.guard()，在 tools/pre-execute 之后对每次工具调用
 *   做单调检查；顶层主管会话只放行 workflow / ask_user_question / read_report
 *   （以及加载 pair-mode 技能本身），执行层子代理只禁止继续派生下级（无递归）。
 *
 * 0.6.0 新增“仅执行报告审阅”：
 * - 只有显式配置 reportReview.enabled=true 才注册 report_register / read_report；
 *   默认不注册，安装不会改变插件启用状态。
 * - 登记由 DS 直接子代理完成，内容为内联 Markdown 或内联 DOCX 字节；不读路径。
 * - 读取只允许顶层主管，按 handle 分页，绑定登记时的真实父会话。
 * - 报告保存在进程内，登记即冻结，TTL 到期失效；不跨重启持久化。
 *
 * 真正的模型切换仍由 `workflow` 工具的 `agent(prompt, { provider, model })`
 * 完成，插件不接管模型路由。0.8.0 起主管使用 DSH 自带的会话模型选择框，
 * 执行模型由输入框下方的执行下拉框（或插件配置页）选择。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import z from "@deepseek-ai/schemastery";
import { registerPairUsage } from "./pair-usage.mjs";
import {
  DEFAULT_EXECUTOR_MODEL,
  DEFAULT_EXECUTOR_PROVIDER,
  decide as decideToolCall,
  resolvePairConfig,
} from "./lib/supervisor-policy.mjs";
import {
  createReportStore,
  createReportTools,
  resolveReportOptions,
} from "./lib/report-review.mjs";
import { fileURLToPath } from "node:url";

const name = "pair-models";
const inject = ["agents", "skills", "sessionProjections", "tools"];

const PROVIDER = "dsh-pair";
const SKILL = "pair-mode";
/** Same bucket as the bundled skill providers. */
const RANK = 600;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const DESCRIPTION = /^description:\s*(.+)$/mu;

/**
 * 把技能文本里的占位符替换成当前配置的执行路由，避免提示词写死模型。
 * @param {string} text
 * @param {ReturnType<typeof resolvePairConfig>} pair
 */
function renderSkillText(text, pair) {
  const executorRoute = pair.executor.model
    ? `${pair.executor.provider}/${pair.executor.model}`
    : `${pair.executor.provider}/*`;
  return text
    .replaceAll("{{executorProvider}}", pair.executor.provider)
    .replaceAll("{{executorModel}}", pair.executor.model)
    .replaceAll("{{executorRoute}}", executorRoute);
}

function readSkillTemplate(directory) {
  const locator = join(directory, "SKILL.md");
  const raw = readFileSync(locator, "utf8");
  const front = FRONTMATTER.exec(raw);
  if (!front) throw new Error(`pair-models: ${locator} has no YAML frontmatter`);
  const description = DESCRIPTION.exec(front[1]);
  if (!description) throw new Error(`pair-models: ${locator} has no description`);
  return {
    locator,
    description: description[1].trim().replace(/^["']|["']$/g, ""),
    content: raw.slice(front[0].length).trim(),
  };
}

function renderSkill(template, pair) {
  return {
    locator: template.locator,
    description: renderSkillText(template.description, pair),
    content: renderSkillText(template.content, pair),
  };
}

/**
 * 插件配置。普通字段修改会重启插件并重新 apply；执行路由字段声明为 volatile，
 * 修改后不重挂插件，由 apply 中的 readPair() 在每次使用时读取 Volatile 当前值。
 * 执行路由同时用于技能文本、工具 guard、用量投影和报告审阅。主管由当前顶层会话模型决定。
 */
export const Config = z.object({
  executorProvider: z.string().default(DEFAULT_EXECUTOR_PROVIDER)
    .description("执行模型所属 provider")
    .volatile(),
  executorModel: z.string().default(DEFAULT_EXECUTOR_MODEL)
    .description("执行模型 id")
    .volatile(),
  reportReview: z.any(),
  reportReviewEnabled: z.boolean(),
  reportTtlMinutes: z.number(),
  reportMaxPerSession: z.number(),
  reportPageChars: z.number(),
});

/**
 * @param ctx - Context carrying the agent registry, skill registry, projections, and tools.
 * @param config - Optional plugin config; reportReview defaults to disabled.
 */
export function apply(ctx, config = {}) {
  // 每次读取当前配置引用；volatile 字段在 apply 后更新时不会重新挂载插件。
  const readPair = () => resolvePairConfig(config);
  registerPairUsage(ctx, () => readPair().executor);
  // 规则层只写提示词靠模型自觉；这里注册的是宿主支持的运行时拦截点。
  // ctx.tools.guard() 是全局单调 guard：返回字符串即拒绝该次工具执行。
  // 沿 parentSession 找顶层主管需要 agent 注册表；找不到时退回严格规则。
  const lookupAgent = (id) => {
    try {
      return typeof ctx?.agents?.get === "function" ? ctx.agents.get(id) : undefined;
    } catch {
      return undefined;
    }
  };
  ctx.tools.guard((exec) => decideToolCall(exec, readPair(), { lookupAgent }));

  const reportOptions = resolveReportOptions(config ?? {});
  if (reportOptions.enabled) {
    const store = createReportStore(reportOptions);
    const reportTools = createReportTools({ ctx, store, getPair: readPair });
    ctx.tools.register(reportTools.register);
    ctx.tools.register(reportTools.read);
  }

  const root = fileURLToPath(new URL("./skills/", import.meta.url));
  const directory = join(root, SKILL);
  const template = readSkillTemplate(directory);
  const buildSkill = () => {
    const skill = renderSkill(template, readPair());
    const candidate = {
      name: SKILL,
      description: skill.description,
      invocation: { modelInvocable: true, userInvocable: true },
      provider: PROVIDER,
      source: "bundled",
      rank: RANK,
      resourceBase: { kind: "directory", path: directory },
      locator: skill.locator,
    };
    const { rank: _rank, locator: _locator, ...summary } = candidate;
    return { candidate, summary, content: skill.content };
  };

  ctx.skills.registerProvider((control) => {
    const dispose = ctx.on("loader/volatile-update", () => control.invalidate());
    control.signal.addEventListener("abort", dispose, { once: true });
    return {
      name: PROVIDER,
      list: () => Promise.resolve([buildSkill().candidate]),
      get: async () => {
        const { summary, content } = buildSkill();
        return { ...summary, content };
      },
    };
  });
}

export { inject, name };
