[English](README.en.md) | 中文

# 双模型主管-执行（dsh-pair-models）v0.8.0

让**当前顶层会话模型**当主管，另一个**执行模型**通过 `workflow` 真正读代码、改文件、跑命令、检索和读 PDF。

- **主管模型**：直接使用 DSH 自带的模型选择框（输入框下方/工具栏里的会话模型选择框）切换；插件不再单独配置主管。
- **执行模型**：在输入框下方新增的“执行”下拉框中选择（或到设置 → 插件 → 双模型主管-执行 → 配置）。默认 `deepseek-account / deepseek-flash`。
- **运行时限制**：顶层主管会话调用检索、读文件/代码、写文件、跑命令等工具会被 `ctx.tools.guard()` 拒绝；只有配置的执行模型子代理可以执行工具，且不得继续派生子代理。
- **自动关闭例外**：当前顶层主管会话的 provider 为 `deepseek-account`（大小写不敏感）时，视为插件对此会话关闭：guard 对顶层主管及其所有派生子代理的全部工具直接放行，用户无需开关插件，技能与 AGENTS.md 规则也不生效。
- **三段式输出**：`【主管 · …】` / `【执行 · …】` / `【主管 · 验收】`；由模型按 `pair-mode` 技能执行，插件提供技能和运行时 guard。

## 输入框下方选择模型

输入框下方的工具栏中：

1. **主管**：沿用 DSH 自带的模型选择框。切换这个框就是切换主管（当前顶层会话模型）。
2. **执行**：新增的“执行”下拉框，列出当前 profile 模型目录里的 provider / model；选中后立即生效（写入 volatile 配置，无需重载插件）。

执行模型也可以通过 **设置 → 插件 → 双模型主管-执行 → 配置** 修改，或直接写进 profile 的 `cordis.patch.yml`：

```yaml
- id: pair-models
  config:
    executorProvider: deepseek-account
    executorModel: deepseek-flash
```

主管与执行可以选同一路由：顶层会话按主管处理，委派出的子代理按执行层处理。

## 分阶段委派

| 规则 | 内容 |
|---|---|
| 拆阶段 | 重任务拆成可验收的阶段（如：只读调查 → 改代码 → 自检 → 收尾），每阶段一条 `workflow` 委派 |
| 指令四件套 | 每条派活指令写清 **SCOPE**、**STOP**、**REPORT**、**BUDGET** |
| 阶段续派 | 阶段在约定范围内通过即可直接派下一阶段，不必每阶段回到用户 |
| 重大变更先沟通 | 改目标/范围/方案/验收判据前先用 `ask_user_question` 确认 |
| 失败停工 | 同一子任务累计失败默认 10 次即停；安全/权限拒绝立即停 |

分阶段、续派、10 次停工是**提示规则**，宿主不计数；工具权限、`agent(...)` 目标检查和执行层无递归由 `ctx.tools.guard()` 硬拦。

## 运行时强制

`ctx.tools.guard(fn)` 是 dsh-tools 的单调 guard，在 `tools/pre-execute` waterfall 之后、真正派发之前执行。返回字符串即拒绝该次工具执行。

| 调用者 | 允许 | 拒绝 |
|---|---|---|
| 顶层会话（主管） | `workflow`（脚本里的 `agent(...)` 必须含配置的执行 provider 与 model 字面量）、`ask_user_question`、`skill` 且 name 为 `pair-mode`、启用报告通道时的 `read_report` | 其余全部：`read`、`glob`、`grep`、`pwsh`、`bash`、`write`、`edit`、`web_search`、`web_fetch`、`present`、`todo_write`、`subagent`、`subagent_fork` 等 |
| 受委派子代理命中执行路由 | 全部执行工具 | `workflow`、`subagent`、`subagent_fork`（无递归） |
| 受委派子代理不是执行模型 | 无 | 所有工具（只能通过 `workflow` 显式委派给执行模型） |
| 无 Agent 的宿主直调 | 全部 | 无 |
| 顶层主管 provider 为 `deepseek-account`（含其派生子代理） | 全部（但 `report_register` / `read_report` 仍只接受真实顶层主管与执行模型直接子代理） | 无（等同插件关闭） |

模型判定：主管 = 当前顶层会话；子代理判定：`session.header.origin === "subagent"` 或 `delegationDepth > 0`。模型路由优先读会话最近一次请求头的 `provider`/`model`（`session.requestHeader()?.config`），为空时退回 Agent 选项。

自动关闭判定：从当前 Agent 沿 `session.header.parentSession` 向上找到顶层主管（由 `ctx.agents.get` 查找父会话），用**顶层主管**的路由判断 provider 是否等于 `deepseek-account`；不使用子代理自己的 provider 代替。找不到顶层父会话（或父会话缺失、循环、超过深度上限）时退回上表的严格规则。

## 生效条件

- 插件在 desktop profile 已启用，且 `pair-models` 这一行在插件页打开。
- 选中/保存执行模型后即时生效（volatile 配置，无需重载插件）；改完代码或技能文本才需要重启 DSH 客户端或重载插件。
- 顶层主管 provider 为 `deepseek-account` 时自动视为插件关闭：不套主管/执行分流、不写三段式、不委派，按普通助手自行使用工具；切回其他主管 provider 后规则自动恢复。
- 规则层（`pair-mode` 技能 + `~/.dsh/AGENTS.md`）负责“让模型知道该怎么做”，运行时 guard 负责“做不到就报错”，两层同时生效。

## 输入框底部的 token 统计

在原有 `tok` 旁分别显示当前会话的 **主管** 和 **执行** 用量。主管按主会话的模型回复累计；执行按该会话派出、且路由命中插件配置执行模型的子任务累计。统计依据模型回报的输入与输出总量，不是上下文窗口大小，也不等同于费用。没有派活时执行为 0；用量未回报或不可读取时不冒充 0。

## 用法

1. 在插件页打开“双模型主管-执行”。
2. 用输入框下方工具栏里的 DSH 自带模型选择框选主管模型；用同一工具栏的“执行”下拉框选执行模型。
3. 直接派活，或说“进入双模型模式”。主管通过 `workflow` 委派执行模型。
4. 主管调用 `read` / `web_search` / `pwsh` 等会直接收到拒绝错误，必须改走 `workflow`。

## 边界与已知局限

- 依赖 `workflow` 工具；每派一次活会多一个子代理，消耗执行模型额度。
- “10 次失败停工”是提示规则，不占运行时计数。
- `workflow` 的目标检查是**文本级启发式**：要求脚本里出现配置的执行 provider 与 model 字面量；把目标藏进变量/别名的脚本会被拒绝。
- 运行时只拦截“工具调用”，不拦截纯文本推理。
- 如果宿主未来改掉 `ctx.tools.guard` 或 `session.header` 字段，guard 会失配；升级 DSH 后需复跑验证。
- 执行模型来自插件配置；具体 provider/model 是否可用由当前 profile 的模型目录决定。

## 安装与来源

这是独立的社区发布副本，插件名为 `dsh-pair-models`，版本 `0.8.0`，插件运行代码未做改动。发布包只包含插件运行所需的源码、界面资源、locale、技能、配置补丁及文档，不包含本地备份、个人配置、登录凭据或用户数据。安装方式和启用状态取决于你使用的 DSH 版本和 profile；本项目不附带全局配置或安装脚本。

## 许可

本项目采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)，版权人为 `Copyright (c) 2026 小灰`。许可证包含不属于标准 MIT 的 Claude 排除条款；详见 [LICENSE](LICENSE)。上游许可来源：[the-shop/mitnc](https://github.com/the-shop/mitnc)。
