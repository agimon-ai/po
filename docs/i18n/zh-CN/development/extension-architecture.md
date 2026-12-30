# 扩展架构

[返回 Po 开发文档](README.md) | [English](../../../development/extension-architecture.md) | [Tiếng Việt](../../vi/development/extension-architecture.md)

Po 中几乎每项能力都以扩展形式打包。单个包可以将后端运行时、Code-mode 命名空间、技能、数据库迁移以及 Web 或原生 UI 视图放在一起。

## 目录布局与构建推导入口

只有 `src/extensions/`（或单数形式 `src/extension/`）对 Po 构建器生效。遵循类似 Next.js 与 TanStack Start 的约定，构建器读取 `src/extensions/` 内的目录路径与文件名，自动构造服务端、Web、原生、MCP 以及 `package.json` 入口：

- **分组 `(name)/`：** 仅用于组织文件的目录，不增加路径段，内部文件仍会被扫描。`(backend)/` 与 `(frontend)/` 是保留分组，用来选择构建端；其他 `(group)/` 目录在不改变路由或作用域的情况下归类相关文件。
- **私有目录 `_<dir>/`：** 仅用于就近存放代码的目录（如 `_lib/` 或 `_components/`），不属于 Po 构建流程。构建器会完全忽略它们，让本地辅助模块可以紧邻路由文件存放。
- **作用域与门控：** `src/extensions/` 为 `host` 作用域，`workspaces/` 为 `workspace` 作用域，`workspaces/sessions/` 为 `session` 作用域。可选的 `mode/<id>/` 与 `domain/<id>/` 目录将贡献限定为仅在对应模式或领域生效。
- **能力面与文件名：** 能力面目录（`contract/`、`api/`、`channel/`、`method/`、`tool/`、`skill/`、`hook/`、`model/`、`slot/`、`fill/`、`action/`、`template/`）声明贡献类型，文件名遵循 `{name}[.{target}][.{platform}].{ext}`（作用域初始化用 `root`，`api/` 下用 `route` 与 `[param]`/`[...catchall]`，`fill/` 与 `action/` 用 `.target` 指明目标插槽）。平台后缀在后端为 `server` 和 `mcp`，在前端为 `web`、`native`、`ios`、`android` 和 `desktop`。包含 `.test`、`.spec`、`.stories` 或 `.edge` 中缀的文件会被常规路由跳过。

在 `src/extensions/` 之外，包内部结构由你自行决定。在本 monorepo 内，各包保持一致的内部布局：

- `src/services/`：纯业务逻辑与 Effect 服务实现，与框架接线分离。
- `src/schemas/`：工具输入、API 契约与服务载荷的校验 Schema。
- `src/types/`：公开 TypeScript 接口与端口契约。
- `src/constants/`：共享 ID、命令名与工具名。
- `src/prompts/`：包自有的按需技能（`SKILL.md` 目录）。
- `src/extensions/(backend)/model/`：每个模型都有一个 `<name>.sqlite.server.ts`。如需支持 PostgreSQL，请为所有模型添加 `<name>.postgres.server.ts`。构建时会在 `drizzle/` 下生成迁移文件。

## 声明式路由定义

扩展使用 `@agimon-ai/po-core/pluginAbi` 提供的工厂辅助函数以声明式方式注册行为，而不是调用命令式注册 API：

- `defineRoot`：挂载作用域级服务、注册共享宿主服务或挂接清理终结器。
- `defineCommand`：为会话注册斜杠命令。
- `defineHook`：在显式阶段或相对顺序上订阅生命周期事件。
- `defineRoute`：在服务端暴露 HTTP 端点。

通过 `inject` 和 `readiness`（`defineReadinessContract`）声明所需服务契约，让运行时管理启动顺序、依赖解析与就绪状态，无需手写重试或轮询循环。

## 宿主中立的运行时代码

`src/` 下的运行时代码必须在本地 Node 宿主与 Cloudflare Workers/Durable Objects 之间保持可移植：

- 依赖宿主绑定的注入式 Effect 服务契约，不要直接读取环境中的 `process.env`、`node:fs` 或 `node:os`。
- 搭配文件系统读取器使用会话准入的 `environment` 与 `homeDirectory`。
- 当模块需要单独的边缘实现时，保持 `X.edge.ts` 的导出与 `X.ts` 一致；仅限 Node 的同步辅助函数放在 `sync.ts` 中。
- 任何宣称替代标准库的服务（例如拦截的 `node:fs` 或 `node:path`）都必须在其支持子集上保持标准签名、选项语义、返回结构与错误行为，对不支持的选项在产生变更前显式失败。Po 专用服务保持独立契约。

## 公开契约与包边界

包之间只能通过显式公开导出通信，绝不能跨包导入内部文件。导入契约绝不能激活其提供方。

在 Po monorepo 内，Po 包之间依赖使用 `workspace:*`，外部依赖使用已发布的 npm 版本。核心、基础层与扩展层的层级划分见 [Po 框架](../framework.md)，新包归属位置见 [Contributing](../../../../CONTRIBUTING.md#choose-the-right-package)。

## UI 定制：插槽、区域与模板

内置的 Web 与原生界面都是可替换的默认实现：

- **插槽与填充（Slots & Fills）：** 扩展将面板、工具卡片、设置分区或活动视图贡献到宿主 UI 包导出的具名插槽中。
- **区域（Regions）：** 扩展可以包裹或替换具名 UI 区域。
- **模板与主题（Templates & Themes）：** 扩展可以提供自定义的 Web 或原生工作区模板与主题。Web 与原生模板独立选择。

区域与模板覆盖如果在运行时抛出异常，会自动回退到默认视图，确保核心信任、审批与连接控制始终可用。无 DOM 依赖的状态在 Web 与原生端共享；只有显式声明的原生模块才会进入移动端产物。

## Code-mode 插件

在 Code mode 中向智能体暴露能力的扩展遵循四条规则：

1. **单一实现：** 独立工具与其 Code-mode 命名空间共享底层逻辑，不要重复实现行为。
2. **按次绑定：** 将命名空间方法绑定到当前运行上下文，并返回结构化、与内部状态解耦的结果。
3. **尊重子智能体边界：** 子智能体继承父会话的限制。需要人直接操作或代表主智能体执行的操作必须设置 `mainAgentOnly: true`。
4. **附带固定使用技能：** 在能力旁提供 `SKILL.md` 指南并声明 `when` 和 `access` 元数据，使智能体能通过 Po Brain 发现并按需加载说明。

## 延伸阅读

- [运行时、作用域与配置](runtime-and-scopes.md)
- [创建个人 Po 插件](../guide/create-personal-plugin.md)
- [Po 框架](../framework.md)
