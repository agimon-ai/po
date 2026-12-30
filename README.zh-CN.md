<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/cli/po-cli/assets/logo.png">
    <source media="(prefers-color-scheme: light)" srcset="packages/cli/po-cli/assets/logo-light.png">
    <img alt="Po" src="packages/cli/po-cli/assets/logo-light.png" width="440">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong> | <a href="README.vi.md">Tiếng Việt</a>
</p>

# Po

**把职责交给你的智能体。**

Po 是一个有明确主见、完全可定制的智能体运行框架，在服务器、边缘节点、Web 和手机上保持一致体验。智能体自主推进工作，只在需要决策时询问你。你可以在方便的时候用手机回复：批准执行，或直接标注需要修改的地方，然后它们继续推进。你不必紧盯每一步。

![Po koala](packages/cli/po-cli/assets/banner.png)

## 安装与启动

需要 macOS 或 Linux（arm64 或 x64）、Node.js 24 或更新版本，以及模型提供方账号或 API Key。

```bash
npm install -g @agimon-ai/po
po
```

首次运行会创建 `~/.po`，安装默认包、构建 Web 控制台并打印本地访问地址（默认绑定回环地址）。打开该地址，在 **Settings > Providers** 中连接模型提供方，即可在 **Help** 模式下开始你的第一个会话。后续运行会直接启动。

- **客户端：** [Web](packages/clients/po-web/README.md) 与 [Native iOS & Android](packages/clients/po-native/README.md)。
- **下一步：** 查看 [使用 Po](docs/i18n/zh-CN/guide/using-po.md)，了解模型档位、配置、审批、自动化与故障排查。
- **Alpha 说明：** 配置与包契约在版本之间仍可能变化。除非启用工作区沙箱，否则选中的工具与插件将以宿主权限运行；详见 [安全与数据边界](docs/i18n/zh-CN/security.md)。

## 为什么构建 Po：Agent Experience (AX)

我们围绕 **Agent Experience (AX)** 构建 Po，让智能体工作更加一致、可靠：把智能体的工作环境以及人与智能体的协作方式当作同一套设计问题。如果工作区仍然逼着你反复解释如何启动项目、手动截图发给智能体看界面、重复昨天做过的决定，或者一直守在电脑前点批准，单靠更强的模型也无法减少人工负担。

我们的目标很直接：让一个人能够让 100 个智能体持续工作，而无需时刻盯守。

- **环境地图，而不是工具墙：** 会话启动时只加载精简的活跃工具集。助手可以查询运行中宿主里还安装了哪些能力，在任务需要时请求批准再启用。
- **直接检查，无需人工传话：** 助手可以直接查看 UI Story 预览、浏览器页面、iOS 模拟器、失败日志和架构 lint 检查，而不必让你一步步验证或截图。
- **共享对象，而非淹没在聊天记录里：** 计划、任务、画布和评审反馈都直接附着在工作对象本身上，不会散落在冗长的对话历史中。
- **有界恢复与异步审批：** 助手在既有权限内自主诊断并重试常规故障，遇到需要人类拍板的情况则停下来，展示确切操作与依据。请求在断线后依然保留，你随时可以用手机或桌面端批准或批注。
- **开箱可用的默认配置，处处可替换：** 从一套可直接工作的默认配置起步，并可针对同一个宿主替换工具、服务，甚至整套 Web 或原生界面。

阅读完整的七要素方法论：[Agent Experience](docs/i18n/zh-CN/agent-experience.md)。

## 使用 Po 的两种方式

### 1. Po 工作区

在本地机器运行，或自托管到你的服务器：

- **常驻宿主：** 会话、计划、产物和定时任务都运行在你的宿主进程上，而不是依赖某个浏览器标签页。
- **按你的节奏审批：** 在执行敏感操作之前，Po 会暂停并清楚展示它要做什么以及原因。你可以从桌面端、Web 或手机端（支持推送通知和生物识别二次确认）进行审批。即使你离线，请求也会等待。如果操作内容发生变化，Po 会重新请求确认。
- **Help 模式：** 检查实时配置、已安装能力与缺失工具，并可审批带回滚能力的环境配置修改。

### 2. Po 框架

核心契约与扩展基础层：

- **基于目录约定的扩展：** 将后端服务、工具、钩子、路由以及 Web 或原生 UI 插槽放入 `src/extensions/`。Po 按目录约定自动发现并装配它们。
- **Po Brain：** 覆盖活跃与可用服务、工具、技能、钩子和 UI 插槽的只读能力地图，让助手按需加载能力。
- **可替换界面：** 针对同一个宿主，你可以替换单个面板、添加自定义工具渲染器，或替换整个 Web 或原生外壳（例如 3D 工作区）。
- **多目标运行时：** 可在 Node.js（SQLite 或 PostgreSQL）上运行，也可将核心运行时部署到 Cloudflare Workers 与 Durable Objects。

## 平台支持

- **本地宿主（主力）：** macOS 和 Linux、Node.js 24+、SQLite 或 PostgreSQL、本地 stdio MCP 服务器，以及可选的操作系统沙箱（macOS Seatbelt、Linux bubblewrap 或容器）。
- **客户端：** Web、桌面端（Electron）以及原生 iOS 与 Android（支持推送通知与生物识别审批强化验证）。
- **Cloudflare Workers 与 Durable Objects：** 支持自托管云端部署。仅限本地的能力（stdio MCP、本地 lint、操作系统沙箱、桌面操作、宿主自有鉴权）不包含在内。
- **Windows：** 暂非主力宿主目标；操作系统沙箱需要 macOS 或 Linux。

完整支持清单见 [平台矩阵](docs/i18n/zh-CN/platforms.md)。

## 文档

- [Agent Experience](docs/i18n/zh-CN/agent-experience.md)：Po 工作区与框架设计背后的七要素方法论。
- [Po 使用指南](docs/i18n/zh-CN/guide/README.md)：日常使用说明与创建个人 Po 插件的分步指南。
- [Po 架构](docs/i18n/zh-CN/architecture.md)：高层系统模型、作用域、扩展机制、生命周期与界面设计。
- [Po 框架](docs/i18n/zh-CN/framework.md)：基于目录约定的扩展如何连接后端能力与前端界面。
- [Po 开发文档](docs/i18n/zh-CN/development/README.md)：面向贡献者的内部机制，包括服务端作用域、配置合并、`po sync`、重载与扩展架构。
- [Po Brain](docs/i18n/zh-CN/brain.md)：横跨后端、Web、原生、提示词、技能与对等节点的实时能力地图与交互式检查器。
- [安全与数据边界](docs/i18n/zh-CN/security.md)：审批、可执行输入、工作区沙箱、远程访问、数据存储与删除。
- [自托管指南](docs/i18n/zh-CN/self-hosting.md)：Node.js（VPS、Docker、Kubernetes，配合 SQLite 或 PostgreSQL）与 Cloudflare Workers 部署、私有访问与发布门禁。
- [平台矩阵](docs/i18n/zh-CN/platforms.md)：macOS、Linux、Windows、Web、原生端、桌面端与 Cloudflare 的能力边界。
- [参考目录](docs/reference/packages.md)：自动生成的包、能力、平台、持久化与一致性清单（英文）。
- [可复现验证库](docs/proof/index.md)：带失败案例与已知限制的分步验证指南（英文）。

参与仓库开发请阅读 [Contributing](CONTRIBUTING.md)。安全漏洞请通过 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

Po 由 [Agimon](https://agimon.ai/about) 维护。Po 本体采用 [Functional Source License 1.1, MIT Future License (FSL-1.1-MIT)](https://agimon.ai/po/license) 许可：除竞争性使用（Competing Use）外可免费用于任何目的，且每个版本发布两年后自动转为 MIT 许可。只有 `packages/core/` 下的第一方包在发布时采用 MIT 许可。扩展基础层和基础工具包采用 FSL-1.1-MIT。托管版 Po Cloud 为专有服务并独立维护。请以各包的 `LICENSE` 文件和 `package.json` 为准。第三方组件保留其各自许可证与声明（见 NOTICE 文件）。在此迁移之前发布的版本仍适用 Business Source License 1.1。
