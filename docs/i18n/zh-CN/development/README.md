# Po 开发文档

[返回 Po 架构](../architecture.md) | [English](../../../development/README.md) | [Tiếng Việt](../../vi/development/README.md)

这些文档说明 Po 的内部运行机制与扩展结构。建议先阅读 [Po 架构](../architecture.md) 了解高层系统模型。

## 目录

- [运行时、作用域与配置](runtime-and-scopes.md)：服务端作用域树、配置文件与合并规则、`po sync`、重载策略、生命周期钩子、多工作区协作与对等发现。
- [扩展架构](extension-architecture.md)：包目录布局、构建推导的入口、声明式路由定义、宿主中立的 Effect 服务、UI 定制与 Code-mode 插件。

## 相关文档

- [Po 框架](../framework.md)：包分层、许可证边界与端到端组合追踪。
- [Po Brain](../brain.md)：横跨后端、Web、原生、提示词、技能与对等节点的只读能力图。
- [创建个人 Po 插件](../guide/create-personal-plugin.md)：在工作区中生成并启用私有插件的分步指南。
- [Contributing](../../../../CONTRIBUTING.md)：仓库开发环境、包归属规则与验证命令。
