# Po 框架

[返回 Po](../../../README.zh-CN.md) | [English](../../framework.md) | [Tiếng Việt](../vi/framework.md)

Po 是一个全栈插件框架，让你用单一包结构同时构建跨服务端、Web 和移动端的智能体应用。你不必手工把后端服务、前端应用和智能体工具拼在一起，而是把每项能力打包成自包含的扩展，再通过选择层、领域和模板组合成完整应用。

## 框架提供的核心能力

- **分层作用域的依赖注入与生命周期：** 基于 Effect 服务与作用域构建的三层服务端树（`host`、`workspace`、`session`）。服务向下传递、在最近的提供方解析，并在作用域关闭时自动清理。
- **全栈插件模型：** 一个包即可同时包含服务端路由、后台服务、数据库迁移、智能体工具、Code-mode 命名空间、按需技能，以及 Web 或原生 UI 视图。
- **宿主中立的运行时契约：** 运行时代码依赖注入的服务契约而非直接依赖 Node.js 全局对象，因此同一份扩展既能运行在本地 Node 宿主，也能运行在 Cloudflare Workers 和 Durable Objects 上。
- **可替换的 UI 组合：** Web 与原生界面由具名插槽、可替换区域以及可切换的工作区模板和主题构成；自定义视图出错时自动回退到默认界面。
- **内置能力发现：** 每个已挂载的服务、插槽、钩子、技能、工具和 UI 贡献都会自动编入只读运行时图谱（Po Brain），让开发者和智能体能够实时查看应用具备哪些能力。
- **脚手架与架构检查：** 模板脚手架生成合规的扩展骨架，Po Lint 自动校验目录布局、公开导出边界与运行时可移植性规则。

## 插件架构

Po 中的每项功能都作为插件构建，并挂载到宿主、工作区或会话树上。

- **清晰边界：** 每个插件在自身的 Effect 作用域中运行，只能通过声明的公开导出与强类型服务契约与其他插件通信。导入契约绝不会自动激活其提供方。
- **声明式注册：** 插件使用轻量工厂辅助函数（`defineRoot`、`defineRoute`、`defineCommand`、`defineHook`）声明根节点、HTTP 路由、命令、钩子、工具、插槽和 UI 填充，而不是手写命令式启动代码。所需服务与就绪契约提前声明，由运行时自动处理启动顺序、依赖解析与清理。
- **跨端同处存放：** 服务端处理器、智能体工具与技能以及前端组件放在同一个包中。客户端构建只包含显式标记的 Web 或原生文件，避免服务端代码进入浏览器或移动端产物。
- **安全重载：** 服务端包从构建产物加载。运行中的会话保留其启动时加载的版本，而宿主与工作区作用域可在安全检查点接纳更新后的构建。

## 基于目录的扩展布局

Po 采用类似 Next.js 与 TanStack Start 的目录约定来发现扩展入口。只有 `src/extensions/`（或单数形式 `src/extension/`）对 Po 构建器生效：构建器根据该目录下的路径与文件名自动生成服务端、Web、原生、MCP 以及 `package.json` 入口。包内其余目录如何组织完全由你决定。

```text
src/extensions/
  (backend)/
    root.server.ts                 # 宿主作用域服务与生命周期
    contract/                      # 在此作用域提供的服务契约
    api/[id]/route.server.ts       # 带动态参数的 HTTP 路由
    channel/                       # 服务端通道与实时事件
    method/                        # RPC 方法
    model/                         # SQLite 模型和可选的 PostgreSQL 模型
    _lib/                          # 同目录私有辅助模块（构建器忽略）
  (frontend)/
    slot/                          # 供其他插件填充的具名 UI 插槽
    fill/Card.target.web.tsx       # 指向其他插件插槽的 UI 填充
    action/                        # 定向 UI 操作
    setting/                       # 设置面板
    template/                      # 自定义 Web 或原生工作区模板
    _components/                   # 同目录私有 UI 辅助模块（构建器忽略）
  workspaces/
    (backend)/                     # 工作区作用域后端贡献
    (frontend)/                    # 工作区作用域 UI 贡献
    sessions/
      (backend)/                   # 会话作用域根节点、工具、技能、钩子、路由
      (frontend)/                  # 会话作用域 UI 填充、插槽、工具渲染器
```

构建器从这棵目录树中识别六项约定：

1. **路由分组 `(name)/`：** 带括号的目录用于组织文件，不增加路径段，类似 Next.js 或 TanStack Start 的路由分组。`(backend)/` 与 `(frontend)/` 是保留分组，同时决定构建端；其他 `(group)/` 目录仅用于分组整理，内部文件仍会被扫描。
2. **私有目录 `_<dir>/`：** 以 `_` 开头的目录（如 `_lib/` 或 `_components/`）仅用于就近存放代码。它不属于 Po 构建流程：构建器会完全跳过，让辅助模块可以紧挨扩展存放而不会变成路由入口。
3. **作用域目录：** 直接位于 `src/extensions/` 下的文件挂载到 `host` 作用域，`workspaces/` 挂载到 `workspace` 作用域，`workspaces/sessions/` 挂载到 `session` 作用域。
4. **门控目录：** `mode/<id>/` 与 `domain/<id>/` 将其下的贡献限定为仅在该模式或领域生效。
5. **能力面目录与路由段：** 目录名声明贡献类型（`contract/`、`api/`、`channel/`、`method/`、`tool/`、`skill/`、`hook/`、`command/`、`model/`、`slot/`、`fill/`、`action/`、`setting/`、`template/`、`theme/`）。在 `api/` 下，子目录直接拼出 URL 路径，`[param]/` 与 `[...catchall]/` 表示动态段，`route.server.ts` 为叶子处理器。
6. **文件名语法 `{name}[.{target}][.{platform}].{ext}`：** `name` 是贡献标识（作用域初始化用 `root`，HTTP 端点用 `route`）。定向能力面（`fill/` 与 `action/`）包含 `.target` 段以指明挂接的目标插槽或界面。 `.platform` 后缀选择运行目标（后端为 `server` 或 `mcp`；前端为 `web`、`native`、`ios`、`android` 或 `desktop`）。包含 `.test`、`.spec`、`.stories` 或 `.edge` 的文件不进入常规路由（`.edge` 用于提供 Cloudflare Workers 替代实现）。

## 插件如何协同工作

同一套目录约定也定义了插件之间如何在不紧耦合、不手写胶水代码的前提下互相集成：

- **后端服务（`contract/` 与 `root.server.ts`）：** 一个插件在 `contract/` 中声明服务契约、从包公开入口导出类型接口，并在 `host`、`workspace` 或 `session` 作用域的 `root.server.ts` 中提供实现。另一个插件只导入公开契约（导入契约绝不会激活提供方），并在自己的 `root.server.ts` 或路由贡献中注入它。服务沿 `host -> workspace -> session` 树向下传播并在最近的提供方处解析。
- **UI 扩展点（`slot/`、`fill/` 与 `action/`）：** 一个插件在 `(frontend)/slot/` 下暴露具名插槽；另一个插件通过在 `(frontend)/fill/` 或 `(frontend)/action/` 下添加文件名指向目标插槽的文件（例如 `ApprovalBanner.session.header.web.tsx`），即可将 UI 或操作挂载进去。
- **生命周期钩子（`hook/`）：** 插件在明确阶段订阅运行时或其他插件发出的生命周期事件，无需修改源插件即可扩展行为。
- **强类型服务端契约（`api/`、`channel/`、`method/`）：** 后端路由、实时通道与 RPC 方法通过公开路由表（`src/types/apiRoutes.ts`）暴露，构建器据此为 Web 与原生前端生成强类型客户端。
- **自动发现：** 因为所有贡献均从 `src/extensions/` 推导，Po Brain 会自动索引已挂载的服务、插槽、钩子、工具与技能，让插件和智能体在运行时可直接检查可用能力。

## 组合与构建应用

应用通过声明式组合扩展装配而成，而不是去 fork 一个单体仓库：

1. **选择运行时层（`presets.yaml`）：** 在宿主（`~/.po/`）或工作区（`.po/`）配置中声明默认包与具名层。层按声明顺序启用并按包标识去重；工作区条目可替换或移除继承自宿主的条目。
2. **配置领域与档案（`domains.yaml`、`profiles.yaml`）：** 用领域决定工作区暴露哪些技能、智能体、钩子与 MCP 服务器，用档案设定人设与环境默认值，而无需新建另一套运行时包依赖图。
3. **添加自定义扩展：** 使用脚手架创建新的扩展包，在 `src/extensions/` 下添加路由模块，并在 `presets.yaml` 中以本地路径或 npm 包引用。
4. **定制或替换界面：** 通过 `fill/` 模块向现有插槽添加面板、设置页或工具渲染器，包裹或替换具名区域，或独立为 Web 或原生端提供自定义工作区 `template/`，无需修改核心包。
5. **同步、校验并运行：** 运行 `po sync` 安装已配置的包、构建本地扩展，并准备服务端、Web、原生和 MCP 产物。使用 `po sync --check` 检查漂移，并运行 Po Lint 验证目录布局、导出边界与运行时可移植性。

## 相关指南

- [Po 架构](architecture.md)
- [扩展架构](development/extension-architecture.md)
- [运行时、作用域与配置](development/runtime-and-scopes.md)
- [创建个人 Po 插件](guide/create-personal-plugin.md)
