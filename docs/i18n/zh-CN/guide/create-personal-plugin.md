# 创建个人 Po 插件

[返回 Po 使用指南](README.md) | [English](../../../guide/create-personal-plugin.md) | [Tiếng Việt](../../vi/guide/create-personal-plugin.md)

本指南介绍如何在不检出 Po 源码的情况下，在自己的工作区中创建私有插件并在会话中启用它。

## 前置条件

确认已安装 `po`：

```bash
po --version
```

Po 通过 `upm` 将运行时包安装到 `<po home>/store` 并维护 `upm.lock` 锁文件，而不是调用外部包管理器。你的会话还需要启用 `@agimon-ai/po-lint`，以便 Po 在激活插件前对其进行校验。

## 1. 生成插件包骨架

Po 内置了 `po-extension` 模板集，其中包含面向私有工作区插件的 `scaffold-po-user-plugin` 模板。在会话中（开启 Help 模式，或通过 `scaffold` 命名空间）预览并生成该包，填入以下参数：

- `packageName`：插件的 npm 包名（例如 `@me/po-standup`）。
- `packageDescription`：简短描述插件用途。
- `commandName`：初始斜杠命令名称，不带前导 `/`（例如 `standup`）。
- `poVersion`：来自 `po --version` 的已安装 Po 版本。
- `pnpmVersion`：如果你还要在插件目录内安装本地开发依赖，填写包管理器版本字符串。
  如果脚手架中途停止并报告结果不完整，请先检查已创建的文件再决定编辑或重跑，不要盲目覆盖。

## 2. 实现行为并安装依赖

编辑 `src/` 下生成的文件来实现你的命令、钩子或路由：

- 使用 `@agimon-ai/po-core/pluginAbi` 提供的声明式路由辅助函数（`defineCommand`、`defineHook`、`defineRoute`、`defineRoot`），不要手写命令式注册调用。
- 使用 `inject` 和 `readiness`（`defineReadinessContract`）声明所需服务，让 Po 管理启动顺序，不要手写本地重试或轮询循环。
- 通过注入的服务契约保持运行时代码宿主中立，不要直接使用环境中的 `process.env` 或 `node:fs`。

在插件目录内安装本地开发依赖时禁用生命周期脚本，并且不要手动运行生成的构建脚本；构建步骤由 `po sync` 负责。对你的插件文件运行 `lint.check`，在继续之前修复所有报错。

## 3. 在 `.po/presets.yaml` 中声明工作区层

在工作区的 `.po/presets.yaml` 中将该插件注册为具名层，使用相对于工作区根目录的路径：

```yaml
layers:
  my-standup:
    packages:
      - ./plugins/po-standup
```

测试阶段先不要将新层加入预设或 `default.packages`，以便先在单个会话中批准并验证它。不要在 `domains.yaml` 中注册 Po 包。

## 4. 信任工作区并运行 `po sync`

在工作区根目录运行：

```bash
po sync
```

`po sync` 会检查工作区信任状态、构建本地插件包并准备其运行时入口。在工作区中显式运行 `po sync` 才会为本地构建建立信任（后台同步绝不会授予信任）。

在会话中检查 `extensions.list`，确认该层显示为 `approvable: true`。如果不可审批，查看报告的原因（例如 lint 错误或尚未同步）并在继续前修复。

## 5. 经审批启用该层

调用 `extensions.enable({ layer: 'my-standup' })` 请求为当前会话启用该层。Po 会弹出审批请求，展示层名称、包构建标识与 lint 证据。

- 批准请求即可在当前会话挂载该插件。沉默或断线不会授予任何权限。
- 如果你之后重新构建了插件，先前的批准会失效，Po 会针对新构建重新请求批准。
- 启用后，检查你的初始斜杠命令是否出现在会话的命令选择器中。

## 6. 为未来会话保持启用

验证满意后，将该层名称加入 `.po/presets.yaml` 的某个预设中，之后新建的会话就会自动加载它。

## 超越个人插件的进阶能力

- **数据库表：** 如果扩展需要自己的 SQLite 或 Postgres 表，请使用可发布的 `scaffold-po-extension` 模板配合 `scaffold-po-database` 特性，而不是 `scaffold-po-user-plugin`。
- **为目标提供指标度量：** 插件可以在 `src/extensions/(backend)/root.server.ts` 中注册宿主级度量源，让宿主跨工作区共享运行一份实例。数值缺失或未授权时应返回不可用状态，不要返回 `0`。
- **深入阅读：** 查看 [扩展架构](../development/extension-architecture.md) 与 [运行时、作用域与配置](../development/runtime-and-scopes.md) 了解完整运行时契约。
