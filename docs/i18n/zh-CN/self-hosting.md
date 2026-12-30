# 自托管 Po

[返回 Po](../../../README.zh-CN.md) | [English](../../self-hosting.md) | [Tiếng Việt](../vi/self-hosting.md)

你可以在自己的基础设施上以 Node.js 宿主（Linux VPS、Docker 或 Kubernetes）或 Cloudflare Workers 与 Durable Objects 运行 Po。Node 宿主同时支持 **SQLite**（零配置默认项）和 **PostgreSQL** 用于持久化宿主与会话数据。

## 部署选项

- **Node.js 宿主（VPS、Docker 或 Kubernetes）：** 在 Linux 或 macOS 上使用 Node.js 24+ 运行完整 Po 运行时，支持 SQLite 或 PostgreSQL 存储，并可使用本机工具、沙箱和 stdio MCP 服务器。
- **Cloudflare Workers 与 Durable Objects：** 在 Cloudflare 基础设施上运行 Po 核心服务端运行时。依赖本机的能力（本地 stdio MCP 服务器、本地 lint、本地操作系统沙箱、桌面操作与宿主自有鉴权）会按策略清晰排除。完整对比见 [平台矩阵](platforms.md)。

## 使用 `po-deploy` 快速开始

请为每次安装准备一个独立目录并运行 [`@agimon-ai/po-deploy`](../../../packages/cli/po-deploy/README.md)（要求 Linux 或 macOS 上的 Node.js 24.11.1+）。它内置 Alchemy 并将部署状态保存在 `.po-deploy/` 中。

无需连接服务器即可预览 VPS 部署计划：

```sh
npx @agimon-ai/po-deploy vps admin@your-vps.example --plan
```

应用 VPS 计划前，请将 `PO_VPS_PO_VERSION` 和 `PO_VPS_PO_WEB_VERSION` 设置为经过验证的版本组合。VPS 与 Cloudflare 的前置条件见 [Po Deploy](../../../packages/cli/po-deploy/README.md)。

## 数据库：SQLite 与 PostgreSQL

Po 的数据库层（`@agimon-ai/po-db`）在 Node 宿主上同时支持 SQLite 和 PostgreSQL。

### SQLite（默认）

默认情况下，Node 宿主将宿主与会话数据保存在 `<po home>/db/po.sqlite`。请将该文件放在具备可靠 POSIX 文件锁的单写入者本地磁盘上（不要使用 NFS）。

### PostgreSQL

对于托管数据库、容器部署或多宿主环境，可安装可选的 [`@agimon-ai/po-db-postgres`](../../../packages/hosts/po-db-postgres/README.md) 宿主适配器，并在 `~/.po/config.yaml` 中启用：

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
```

通过 `PO_DATABASE_URL` 环境变量传入连接串，或将 `urlEnv` 替换为 `secretFile` 指向 `<po home>/db` 之外仅所有者可读的文件（`0600`）。宿主数据与会话存储共享同一个连接池；若适配器或密钥缺失，宿主会显式报错，绝不会静默回退到 SQLite。切换适配器不会自动迁移现有的 SQLite 数据。

所有启用的存储服务都需要 PostgreSQL 模型和迁移文件。切换适配器不会复制 SQLite 数据。边缘宿主仅支持 SQLite。

### 可信宿主覆盖配置

只提供 SQLite 模型的插件在 PostgreSQL 上会停止运行，并在提示中指明插件名称。你可以在宿主的 `config.yaml` 中按包名、模型名和方言自行补上缺少的模型：

```yaml
database:
  adapter: postgres
  urlEnv: PO_DATABASE_URL
  models:
    '@example/po-notes':
      notes:
        postgres:
          entry: ./database-models/notes.postgres.server.ts
```

路径相对于 `config.yaml` 所在的文件夹，且文件必须确实位于该文件夹内。文件的默认导出是一个 `definePostgresModel`，其表必须与插件的 SQLite 表一致。在该文件夹中安装 `@agimon-ai/po-build`、`@agimon-ai/po-db-postgres` 和 `drizzle-orm`，然后运行：

```sh
po db prepare @example/po-notes
po db approve @example/po-notes <digest>
po db migrate --dry-run
po db migrate --apply
```

`prepare` 会编译该文件，并输出 SQL 和一个摘要值。在你批准该摘要之前，任何内容都不会被使用。服务器从不编译这些文件：启动时它会检查 `<po home>/db-models` 中已批准的副本，如有任何改动就停止该插件。

- 只有宿主的 `config.yaml` 可以设置此项。来自工作区、仓库、会话或插件的配置会被拒绝。
- 它只用于补缺。不能替换 Po 自带的包，也不能替换插件已提供的方言。
- 插件更新改变了表结构后，请更新你的文件，然后重新准备并批准。已应用的修订永远不会被改写。
- 如果插件的后续版本自带 PostgreSQL 支持，插件会停止运行，直到你将其第一个迁移与现有的表进行比较并移除该条目。

### 升级与迁移

升级 Po 或添加拥有数据库表的插件之前：

1. 为你的 SQLite 文件或 PostgreSQL 数据库制作可恢复的备份。
2. 使用 `po db status` 和 `po db migrate --dry-run` 检查待执行的变更。
3. 使用 `po db migrate --apply` 应用已评审的迁移计划，然后再次运行 `po db status` 确认。

## 私有浏览器访问

自托管 Node 部署默认不会向公网暴露 Po 的本地端口：

- **SSH 隧道（VPS 默认方式）：** 需要打开 Po Home 时，通过 SSH 转发回环端口。
- **使用 Tailscale Serve 的私有 HTTPS（可选）：** 参考 [Tailscale Serve 配置](../../../templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve)，在你的 tailnet 内终止 TLS 并路由到 Po 的来源固定网关。不要启用 Tailscale Funnel，也不要直接暴露本地 Po Home 监听端口。

## 目标平台验证状态

部署起步模板会创建全新的 Po 宿主，不会迁移现有工作区、会话或凭据。下表中不少目标目前具备本地夹具测试覆盖，而非完整的托管端到端验证；投入实际使用前，请在你的部署上跑完下方的运维核验清单。

| 目标                                                                                                                                                                                                            | 访问方式                              | 当前状态                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [Linux VPS](../../../templates/po-selfhost-vps/)                                                                                                                                                                | SSH 隧道（默认）或 Tailscale Serve    | 已通过安装、初始化、重启、升级带对话恢复、回滚与冷恢复夹具测试。                                                                          |
| [Cloudflare Workers](../../../templates/po-selfhost-cloudflare/)                                                                                                                                                | HTTPS URL + 所有者令牌登录            | 已在临时 Worker 上验证登录、模型轮次与对话重开；升级与恢复已在本地 `workerd` 验证。                                                       |
| [Docker](../../../templates/po-selfhost-docker/)                                                                                                                                                                | 不暴露公网端口（SSH / 私有网络）      | 已在本地 arm64 与经 SSH 的远程 Docker 上验证非 root 启动、单写入者互斥与卷保留。                                                          |
| [Kubernetes](../../../templates/po-selfhost-kubernetes/)                                                                                                                                                        | 受 RBAC 限制的 `kubectl port-forward` | 已在本地 `kind` 集群验证单 Pod 写入互斥、PVC 保留与就绪检查；托管云 CSI 验证待完成。                                                      |
| [Hetzner](../../../templates/po-selfhost-hetzner/) 与 [AWS EC2](../../../templates/po-selfhost-ec2/)                                                                                                            | 仅 SSH 虚拟机供给 + VPS 模板          | 已通过供给计划夹具测试；真实云端端到端验证待完成。                                                                                        |
| [Railway](../../../templates/po-selfhost-railway/)、[Fly Machines](../../../templates/po-selfhost-fly/)、[AWS ECS](../../../templates/po-selfhost-ecs/)、[Cloud Run](../../../templates/po-selfhost-cloud-run/) | 早期平台评估                          | 因副本固定、卷保留或 WebSocket/文件锁限制，暂不适合作为开箱即用的 SQLite 模板。请使用 PostgreSQL，或带持久化单写入存储的虚拟机/容器宿主。 |

### 运维核验清单

在把任何已部署目标用于真实工作之前，先执行以下检查：

1. **拒绝未授权访问：** 确认隧道、端口转发或已鉴权会话之外的请求全部被拒绝。
2. **验证模型提供方配置：** 登录后确认你的模型提供方显示在 **Settings > Providers** 中。
3. **运行标记轮次：** 发送包含唯一标记字符串的真实提示词，确认模型正常回复。
4. **验证断线重连：** 断开并重新连接浏览器，确认重新接入同一个会话。
5. **验证重启或恢复后的持久化：** 执行重启、升级或备份恢复，确认会话记录仍保留该标记轮次。

## 带私有插件的自定义 Cloudflare Worker

若想在不修改 Po 的前提下将自己的私有 Po 扩展打包进 Cloudflare Worker，请参考 [Cloudflare 示例应用](../../../tests/po-cloudflare-sample/)。先构建你的扩展，将其目录传给 `@agimon-ai/po-cloudflare-kit/build` 的 `buildCloudflare`；在本仓库之外构建时，请将 `workspace:*` 依赖替换为对应的已发布 Po 版本。

## 发布门禁

在发布自托管目标或跨宿主版本之前，必须在目标基础设施上确认真实发布证据（不能只看干跑计划或 `/healthz`）：

- 干净安装、已鉴权浏览器访问、WebSocket 重连以及真实模型对话轮次。
- 重启、升级与备份恢复后可恢复同一对话记录，且不发生静默重放。
- 独占存储归属（SQLite）或经过验证的 PostgreSQL 迁移，卸载时除非显式清除，否则保留用户数据。
- 对于多宿主与远程中继发布，需验证撤销访问后立即关闭活跃流、丢失确认不会启动重复会话或工作流，以及回滚能干净禁用新的远程连接。
- 发布宿主更新时遵循 [Native Host API 语义化版本策略](architecture.md#native-host-api-语义化版本策略)。
