# 使用 Po

[返回 Po 使用指南](README.md) | [English](../../../guide/using-po.md) | [Tiếng Việt](../../vi/guide/using-po.md)

安装完 Po 后（见 [安装与启动](../../../../README.zh-CN.md#安装与启动)），本指南介绍日常使用中的模型提供方配置、工作区、配置文件、审批、自动化与故障排查。

## 模型提供方与模型档位

打开 `po` 打印的本地地址：

1. **连接提供方：** 在引导过程中登录或填写 API Key，或之后在 **Settings > Providers** 中添加。
2. **设置默认项：** 在 **Settings > Providers** 中选择默认思考强度，并将常用模型置顶到模型选择器中。
3. **配置模型档位：** 在 **Settings > Providers > Models** 中为各档位（`fast`、`standard`、`strong`）分配模型，并选择新会话默认使用的档位。新会话会自动选取该档位中第一个已登录的模型，若均不可用则回退到 `models.default`。

这些配置按宿主保存在 `~/.po/config.yaml` 中（请将示例模型 ID 替换为你的提供方支持的模型）：

```yaml
models:
  defaultTier: strong
  default: anthropic/claude-opus-5
  thinking: medium
  pinned: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol]
  tiers:
    strong:
      models: [anthropic/claude-opus-5, openai-codex/gpt-5.6-sol:high]
providers:
  packages: [npm:some-provider-package]
```

如需添加以 Pi 包形式发布的提供方（例如 Vertex 或 Bedrock），运行 `po install-pi <source>`（`<source>` 可以是 `npm:<package>`、`git:<host>/<repo>` 或本地路径）并重启 Po。详见 [Providers](../../../../packages/cli/po-cli/README.md#providers)。

## 工作区与会话

**工作区（Workspace）** 是 Po 宿主准入的目录或代码仓库。**会话（Session）** 是在工作区内运行的一次对话。

- 在代码仓库内运行 `po` 会将该目录注册为工作区（执行 `po sync` 时）并打开 Web 控制台。
- 如需分步执行初始化，使用 `po init` 在 `~/.po` 中补齐缺失文件，使用 `po sync` 安装已配置的包并注册当前仓库。设置 `PO_AUTO_SYNC=0` 可禁用后台同步。
- 未指定工作区时启动的会话归属于宿主的 Default 工作区。
- 将不相关的项目放在不同工作区中，以便每个仓库维护自己的 `.po/` 配置与扩展层。

## 模式与按需能力

Po 在每个会话中保持精简的活跃工具集，而不是一开始就加载全部能力：

- **Help 模式：** 当你需要助手检查当前环境、解释已安装内容，或提出插件、提示词、模型档位修改建议时，开启 Help 模式（通过会话 Modes 菜单或 `/mode help`）。初次引导时，Home 协调器默认开启 Help 模式。
- **Plan 模式：** 在编辑文件或执行有副作用的操作前，先起草并评审结构化计划。
- **Goal 模式：** 跨多轮对话追踪多步骤目标（[po-goal](../../../../packages/modes/po-goal/README.md)）。

当任务需要尚未启用的技能、插件或工作区扩展层时，助手会读取运行时能力地图（[Po Brain](../brain.md)）找到可用项，并请求你批准在当前会话中开启。

## 配置

五个控制项共同决定一个会话的形态：

- **Plugins（插件）：** 提供具体能力。可在 Plugins 页面选择宿主或工作区需要的内容。
- **Presets（预设）：** 选择会话加载哪些运行时包层。
- **Modes（模式）：** 在当前预设内临时开启特定行为：Help、Plan、Goal、Voice 和 Computer use。
- **Domains（领域）：** 从已配置的插件中选择技能、辅助智能体、钩子和 MCP 访问权限。
- **Profiles（档案）：** 设置可选的人设与环境默认参数。

你的个人默认配置位于 `~/.po/`，项目级覆盖位于 `<repo>/.po/`。两个目录使用相同的四个文件：

- `config.yaml`：默认模型档位、置顶模型、思考强度、模型提供方包与服务端重载设置。
- `presets.yaml`：默认运行时包、具名扩展层，以及将多个层打包在一起的预设。
- `domains.yaml`：选中的技能、辅助智能体、钩子与 MCP 服务器访问权限。
- `profiles.yaml`：人设与会话默认参数。

代码仓库还可以在 `<repo>/.po/workspaces.yaml` 中声明具名工作区。家目录配置先加载，工作区配置按明确合并规则覆盖（例如在 `<repo>/.po/presets.yaml` 中声明同名层会替换家目录中的同名层，将其设为 `null` 则移除该层）。修改包或本地扩展后，在工作区运行 `po sync`，让 Po 提前完成安装与构建。详见 [运行时、作用域与配置](../development/runtime-and-scopes.md)。

## 审批与远程访问

需要你审批的工具会显示审批卡片并等待回应，即使你离线或重启 Po 也不会丢失。沉默或超时绝不会自动批准，且并非每个工具都会先询问；关于哪些操作以宿主权限运行，见 [安全边界](../security.md#可执行输入)。

- **精确绑定：** 批准仅适用于你评审过的确切操作与证据。如果输入、目标或包构建在执行前发生变化，Po 会重新请求决定。
- **手机与桌面端评审：** 阅读 [远程访问](../security.md#远程访问) 并配对原生 iOS 或 Android 应用，即可离开电脑也能查看待审批请求、留下反馈并批准或拒绝。宿主上的待审批卡片始终是权威记录；批准前请核对宿主、工作区与确切操作。

## 自动化

- **任务（Tasks）：** 对于多步骤请求，Po 会在持久化任务列表中追踪步骤，跨上下文压缩保留进度，并可将单个任务交给后台子智能体。
- **日历（Calendar）：** 使用 [Calendar](../../../../layers/automation/po-calendar/README.md) 为会话安排一次性、固定间隔或 cron 定时任务。Calendar 要求其包位于家目录默认预设中，且需要运行中的服务器来派发定时任务。安排任务前请先审查工作区权限与外部影响，不再需要时显式取消已保存的事件。
- **工作流（Workflow）：** 使用 [Workflow](../../../../layers/automation/po-workflow/README.md) 运行带产物与依赖关系的多步骤流程。

## 诊断与恢复

在你的工作区运行：

```bash
po doctor
po sync --check
```

健康环境会报告 `no problems found` 与 `po sync is up to date`。如果缺少包或构建产物，运行 `po sync` 后重试。若想在不启动会话或 MCP 服务器的情况下检查预设解析结果：

```bash
po --preset copilot --no-domains --no-mcp --explain
```

当工具失败或会话行为异常时，Po 会在本地日志库中记录失败信息、追踪记录与 Token 用量，方便你或助手直接排查，无需翻找终端滚动输出。

- **模型不可用：** 打开 **Settings > Providers**，确认提供方显示 **Connected**，并在会话模型选择器中选择可用模型。在 Settings 中修改默认模型对新会话生效。
- **升级与备份：** 不要通过删除 `~/.po` 来排查问题：其中保存着你的配置、会话历史、信任状态和定时任务。升级前请备份 `~/.po`（包括其中的 `calendar` 目录），升级后同时重启客户端与服务器。

## 下一步

- [创建个人 Po 插件](create-personal-plugin.md)
- [运行时、作用域与配置](../development/runtime-and-scopes.md)
- [安全与数据边界](../security.md)
