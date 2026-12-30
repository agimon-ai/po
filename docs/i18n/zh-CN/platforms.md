# 平台矩阵

[返回 Po](../../../README.zh-CN.md) | [English](../../platforms.md) | [Tiếng Việt](../vi/platforms.md)

Po 可运行于本地宿主、Web 浏览器、原生移动设备、桌面端外壳以及 Cloudflare Workers/Durable Objects。能力会因宿主运行时而异；在存在平台限制的地方，Po 明确标注边界，而不宣称处处完全一致。

## 宿主运行时

| 运行时                                   | 状态                     | 隔离 / 沙箱                         | 持久化                          | 说明                                                                                        |
| ---------------------------------------- | ------------------------ | ----------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------- |
| **macOS (Node.js 24+)**                  | 主力本地宿主             | Seatbelt (`sandbox-exec`)、容器沙箱 | 本地 SQLite / Postgres          | 完整支持本地 stdio MCP、`po-lint`、`po-sandbox`、桌面操作                                   |
| **Linux (Node.js 24+)**                  | 主力本地宿主             | bubblewrap (`bwrap`)、容器沙箱      | 本地 SQLite / Postgres          | 完整支持本地 stdio MCP、`po-lint`、`po-sandbox`                                             |
| **Cloudflare Workers / Durable Objects** | 云端运行时 (`po-deploy`) | V8 Isolate + Durable Object 状态    | Durable Object SQLite / D1 / R2 | 按云端对等策略排除本地 stdio MCP、本地 `po-lint`、本地 `po-sandbox`、桌面操作与宿主自有鉴权 |
| **Windows**                              | 暂非主力本地宿主         | 暂不支持操作系统级沙箱              | N/A                             | 在出现通过验证的 Windows 执行测试前，请勿假设具备 Windows 沙箱对等能力                      |

## 客户端界面

| 客户端                   | 包 / 层                      | 能力                                                        | 已知边界                                     |
| ------------------------ | ---------------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| **Web 控制台**           | `packages/clients/po-web`    | 完整工作区界面、审批、Help 模式、创作画布                   | 运行于浏览器沙箱，连接本地或远程 Po 宿主     |
| **Native iOS & Android** | `packages/clients/po-native` | 移动端优先审批、固定证据评审、推送通知、iOS Live Activities | 原生 UI 组件；不运行 WebGL2 `po-template-3d` |
| **3D 工作区 (Outback)**  | `layers/ui/po-template-3d`   | 交互式 WebGL2 3D 工作区环境                                 | **仅限 Web**（原生移动端不可用）             |

## 按操作系统划分的沙箱支持

- **macOS：** 默认拒绝的 Seatbelt 配置与基于容器的沙箱。
- **Linux：** 默认拒绝的 bubblewrap (`bwrap`) 与基于容器的沙箱。
- **Windows：** Po 尚未实现原生操作系统沙箱；沙箱可用性检查会直接拒绝 Windows，而不是悄悄回退到无沙箱执行。

## 相关指南

- [安全与数据边界](security.md)
- [自托管指南](self-hosting.md)
- [Po 框架](framework.md)
