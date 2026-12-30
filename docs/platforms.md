# Platform Matrix

[Back to Po](../README.md)

Po runs across local hosts, web browsers, native mobile devices, desktop shells, and Cloudflare Workers/Durable Objects. Capabilities vary explicitly by host runtime; Po does not claim universal parity where platform constraints apply.

## Host runtimes

| Runtime                                  | Status                       | Isolation / Sandbox                            | Persistence                     | Notes                                                                                                                          |
| ---------------------------------------- | ---------------------------- | ---------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **macOS (Node.js 24+)**                  | Primary local host           | Seatbelt (`sandbox-exec`), container sandboxes | Local SQLite / Postgres         | Full local stdio MCP, `po-lint`, `po-sandbox`, computer use                                                                    |
| **Linux (Node.js 24+)**                  | Primary local host           | bubblewrap (`bwrap`), container sandboxes      | Local SQLite / Postgres         | Full local stdio MCP, `po-lint`, `po-sandbox`                                                                                  |
| **Cloudflare Workers / Durable Objects** | Cloud runtime (`po-deploy`)  | V8 isolate + Durable Object state              | Durable Object SQLite / D1 / R2 | Excludes local stdio MCP, local `po-lint`, local `po-sandbox`, computer use, and host-owned auth under the cloud parity policy |
| **Windows**                              | Not yet a primary local host | OS-level sandboxing not yet supported          | N/A                             | Do not assume Windows sandbox parity until a passing Windows execution test exists                                             |

## Client surfaces

| Client                     | Package / Layer              | Capabilities                                                                            | Known boundaries                                           |
| -------------------------- | ---------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Web Console**            | `packages/clients/po-web`    | Full workspace UI, approvals, Help mode, authoring canvases                             | Browser sandboxed; talks to local or remote Po host        |
| **Native iOS & Android**   | `packages/clients/po-native` | Mobile-first approvals, pinned evidence review, push notifications, iOS Live Activities | Native UI components; does not run WebGL2 `po-template-3d` |
| **3D Workspace (Outback)** | `layers/ui/po-template-3d`   | Interactive WebGL2 3D workspace environment                                             | **Web-only** (not available on native mobile)              |

## Sandbox availability by OS

- **macOS:** Deny-default Seatbelt profile and container-backed sandboxes.
- **Linux:** Deny-default bubblewrap (`bwrap`) and container-backed sandboxes.
- **Windows:** Native OS sandboxing is not implemented in Po; the sandbox availability check rejects Windows rather than falling back to unsandboxed execution.

## Related guides

- [Security and data boundaries](security.md)
- [Po self-hosting](self-hosting.md)
- [Po Framework](framework.md)
