---
name: help-how-to-lang-vi
description: 'Vietnamese (vi) for Po: what the pack covers and how to add or fix a translation.'
---

# Vietnamese pack

`@agimon-ai/po-lang-vi` enables Vietnamese (vi) on web, mobile, server notifications and the CLI. Load `help-how-to-lang` for how keys and fallbacks work.

## Adding or fixing a translation

- Edit `locales/vi.json` in the package that owns the English call site.
- Keep every `{placeholder}` from the English text. Run `pnpm --filter @agimon-ai/po-lang extract:check` to check coverage, ownership and placeholders.
- Write plain, friendly Vietnamese as a reader in Vietnam expects it, addressing the person as "bạn". Keep product names (Po, Jade) and technical identifiers in Latin script, unchanged.
- A missing key falls back to English at runtime. Ship new Po copy with its Vietnamese translation so the parity check stays green.
- The first full catalog was machine translated against this glossary. Prefer a native speaker's correction over the glossary when they disagree, then update the glossary.

## Glossary

| English                                                      | vi                                               |
| ------------------------------------------------------------ | ------------------------------------------------ |
| session / workspace / host                                   | phiên / không gian làm việc / máy chủ            |
| artifact / space / canvas                                    | tệp kết quả / không gian / bảng vẽ               |
| agent / subagent / skill                                     | tác tử / tác tử con / kỹ năng                    |
| plugin / layer / mode                                        | plugin / lớp / chế độ                            |
| plan / workflow / task                                       | kế hoạch / quy trình / tác vụ                    |
| approval / approved                                          | phê duyệt / đã phê duyệt                         |
| model / provider / preset / content domain                   | mô hình / nhà cung cấp / cấu hình sẵn / lĩnh vực |
| profile (persona or environment) / profile (account details) | hồ sơ vai trò / hồ sơ cá nhân                    |
| Vault / identity home / hub                                  | Kho bảo mật / trang định danh / trung tâm        |
| account / computer / home (navigation)                       | tài khoản / máy tính / trang chủ                 |
| memory / runner / code mode                                  | bộ nhớ / trình chạy / chế độ mã                  |
| browse / calendar / team                                     | trình duyệt / lịch / nhóm                        |
| settings / sign in / sign out                                | cài đặt / đăng nhập / đăng xuất                  |

Use "phím dẫn Space" for Leader Space and "phím cách" for the key in ordinary instructions. Use Vietnamese sentence case and the ellipsis character `…`. Preserve commands, flags, paths, environment variables, tool names, and product names such as Po, Po Cloud, MCP, Pi, Codex, Claude Code, OAuth, Docker, Markdown, iOS and Android.
