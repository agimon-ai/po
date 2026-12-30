---
name: help-how-to-lang-zh
description: 'Simplified Chinese (zh-CN) for Po: what the pack covers and how to add or fix a translation.'
---

# Simplified Chinese pack

`@agimon-ai/po-lang-zh` enables Simplified Chinese (zh-CN) on web, mobile, server notifications and the CLI. Load `help-how-to-lang` for how keys and fallbacks work.

## Adding or fixing a translation

- Edit `locales/zh-CN.json` in the package that owns the English call site.
- Keep every `{placeholder}` from the English text. Run `pnpm --filter @agimon-ai/po-lang extract:check` to check coverage, ownership and placeholders.
- Use plain, warm Mandarin as a mainland reader expects it. Keep product names (Po, Jade) and technical identifiers in Latin script.
- A missing key falls back to English at runtime. Ship new Po copy with its zh-CN translation so the parity check stays green.

## Glossary

| English                                                      | zh-CN                    |
| ------------------------------------------------------------ | ------------------------ |
| session / workspace / host                                   | 会话 / 工作区 / 主机     |
| artifact / space / canvas                                    | 产物 / 空间 / 画布       |
| agent / subagent / skill                                     | 智能体 / 子智能体 / 技能 |
| plugin / layer / mode                                        | 插件 / 层 / 模式         |
| plan / workflow / task                                       | 计划 / 工作流 / 任务     |
| approval / approved                                          | 审批 / 已获批            |
| model / preset / content domain                              | 模型 / 预设 / 领域       |
| profile (persona or environment) / profile (account details) | 角色配置 / 个人资料      |
| Vault / identity home / hub                                  | 凭据库 / 身份主页 / 中枢 |
| account / computer / home (navigation)                       | 账户 / 电脑 / 首页       |
| memory / runner / code mode                                  | 记忆 / 运行器 / 代码模式 |
| browse / calendar / team                                     | 浏览 / 日历 / 团队       |

Use 前导键 Space for Leader Space and 空格键 for the key in ordinary instructions. Use Chinese punctuation in prose, such as `…` and `（Esc）`. Preserve commands, flags, paths, environment variables, tool names, and product names such as Po, Po Cloud, MCP, Pi, Codex, Claude Code, OAuth, Docker, Markdown, iOS and Android.
