<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/cli/po-cli/assets/logo.png">
    <source media="(prefers-color-scheme: light)" srcset="packages/cli/po-cli/assets/logo-light.png">
    <img alt="Po" src="packages/cli/po-cli/assets/logo-light.png" width="440">
  </picture>
</p>

<p align="center">
  <strong>Give your agents responsibilities.</strong> <a href="https://bampo.dev">bampo.dev</a>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a> | <a href="README.vi.md">Tiếng Việt</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@agimon-ai/po"><img alt="Latest npm version" src="https://img.shields.io/npm/v/@agimon-ai/po?logo=npm"></a>
  <a href="#install-and-launch"><img alt="Node.js 24 or newer" src="https://img.shields.io/badge/Node.js-24%2B-43853d?logo=nodedotjs&amp;logoColor=white"></a>
  <a href="docs/architecture.md"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="https://agimon.ai/po/license"><img alt="License: MIT and FSL-1.1-MIT" src="https://img.shields.io/badge/license-MIT%20%2B%20FSL--1.1--MIT-6856a6"></a>
  <a href="#try-po-in-your-browser"><img alt="Try four live demos" src="https://img.shields.io/badge/live_demos-4-00796b"></a>
  <a href="#cloudflare-workers"><img alt="Deploy to Cloudflare" src="https://deploy.workers.cloudflare.com/button"></a>
  <a href="https://discord.gg/fJmjH4mwu5"><img alt="Join the Po Discord" src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&amp;logoColor=white"></a>
</p>

<p align="center">
  Po is built by <a href="https://agimon.ai">agimon.ai</a> · <a href="#install-and-launch">Install</a> · <a href="#documentation">Documentation</a>
</p>

# Po

Po is an opinionated, fully customizable agent harness that works the same on a server, at the edge, on the web, and on your phone. Your agents get on with the work and ask when they need a decision. Answer from your phone when it suits you: approve the work, or mark exactly what to change, and they carry on. You don't have to watch every step.

## Install and launch

### Po Desktop for Apple silicon

[Download Po Desktop for macOS (ARM64, DMG)](https://github.com/agimon-ai/po/releases/download/desktop-v0.0.1-alpha.2/Po-0.0.1-alpha.2-arm64.dmg). Open the disk image and drag Po to Applications. This alpha includes its own runtime and does not include Po Cloud sign-in.

### Cloudflare Workers

[Set up a new Po host](templates/po-cloudflare-worker/README.md) with GitHub and Cloudflare. Deploy three private Workers first, then the public host. Each targets the Workers Free upload limit. CPU and usage quotas still apply. No terminal or Cloudflare API token is needed.

### Command line

Requires macOS or Linux (arm64 or x64), Node.js 24 or newer, and a model provider account or API key.

```bash
npm install -g @agimon-ai/po
po
```

The first run creates `~/.po`, installs the default packages, builds the web console, and prints the local URL (bound to loopback by default). Open that URL to connect a model provider under **Settings > Providers** and start your first session in **Help** mode. Later runs start immediately.

- **Clients:** [Web](packages/clients/po-web/README.md) and [Native iOS & Android](packages/clients/po-native/README.md).
- **Next steps:** See [Using Po](docs/guide/using-po.md) for model tiers, configuration, approvals, automation, and troubleshooting.
- **Alpha notice:** Configuration and package contracts can change between releases. Selected tools and plugins run with host privileges unless you enable a workspace sandbox; see [Security and data boundaries](docs/security.md).

## Watch the demo

**[▶ Watch the Po demo on YouTube](https://youtu.be/DPSt3yrGqLI)**

## Try Po in your browser

Pick a screenshot to open that layout in the live playground. No installation, account, or API key required.

<table>
  <tr>
    <td width="50%" align="center"><a href="https://demo-outback.bampo.dev/"><img src="docs/guide/playgrounds/3d.jpg" alt="Po by the campfire in a 3D campsite"><br><strong>Explore Outback (3D) →</strong></a></td>
    <td width="50%" align="center"><a href="https://demo-advanced.bampo.dev/"><img src="docs/guide/playgrounds/advanced.jpg" alt="Plugin catalog alongside the session sidebar"><br><strong>Explore Advanced →</strong></a></td>
  </tr>
  <tr>
    <td width="50%" align="center"><a href="https://demo-desktop.bampo.dev/"><img src="docs/guide/playgrounds/desktop.jpg" alt="Po’s desktop with the Home window open"><br><strong>Explore Desktop →</strong></a></td>
    <td width="50%" align="center"><a href="https://demo-elegant.bampo.dev/"><img src="docs/guide/playgrounds/elegant.jpg" alt="Po’s workspace with a compact session list"><br><strong>Explore Elegant →</strong></a></td>
  </tr>
</table>

Choose **Explore first** to look around, or load the optional 731 MB model to chat locally. Conversations stay in your browser.

## Why we built Po: Agent Experience (AX)

We built Po around **Agent Experience (AX)** to bring consistency and reliability to agent work: designing the agent's working environment and how a person collaborates with it as one discipline. A stronger model alone does not remove manual work if the workspace still forces you to explain how to run the project, paste screenshots of a changed screen, repeat yesterday's decisions, or stay online to click approve.

Our goal is direct: one person should be able to let 100 agents work without constant supervision.

- **A map of the environment, not a wall of tools:** Sessions start with a small active toolset. Assistants query what else is installed in the running host and ask for approval to turn it on when a task needs it.
- **Direct inspection:** Assistants inspect UI story previews, browsers, iOS simulators, failure logs, and lint checks directly instead of asking you to verify each step or send screenshots.
- **Shared objects over chat transcripts:** Plans, tasks, canvases, and review feedback stay attached to the work itself instead of getting buried in chat history.
- **Bounded recovery and async approval:** Assistants diagnose and retry routine failures within existing authority, then stop and show the exact action and evidence when a decision is needed. Requests wait across disconnects so you can approve or annotate from your phone or desktop.
- **Opinionated defaults, replaceable pieces:** Start with a working setup, and swap tools, services, or the entire web and native UI against the same host.

Read the full seven-factor methodology in [Agent Experience](docs/agent-experience.md).

## Two ways to use Po

### 1. Po Workspace

Run locally on your machine or self-host on a server:

- **Persistent host:** Sessions, plans, artifacts, and scheduled jobs run on your host, not in a browser tab.
- **Approve when it suits you:** Before a sensitive action, Po stops and shows you exactly what it wants to do and why. Approve from desktop, web, or phone (push notifications and biometric confirmation). The request waits for you, even if you go offline. If the action changes, Po asks again.
- **Help mode:** Inspect live configuration, installed capabilities, and missing tools, and approve proposed setup changes with rollback.

### 2. Po Framework

Core contracts and extension foundations:

- **Folder-based extensions:** Place backend services, tools, hooks, routes, and web or native UI slots under `src/extensions/`. Po discovers and wires them by folder convention.
- **Po Brain:** A read-only map of active and available services, tools, skills, hooks, and UI slots so assistants load capabilities on demand.
- **Replaceable UI:** Swap a panel, add custom tool renderers, or replace the entire web or native shell (such as a 3D workspace) against the same host.
- **Multi-target runtime:** Run on Node.js (SQLite or PostgreSQL) or deploy the core runtime to Cloudflare Workers and Durable Objects.

## Platform support

- **Local host (primary):** macOS and Linux, Node.js 24+, SQLite or PostgreSQL, local stdio MCP servers, and optional OS sandboxes (Seatbelt on macOS, bubblewrap on Linux, or containers).
- **Clients:** Web, Desktop (Electron), and Native iOS and Android (push notifications and biometric approval step-up).
- **Cloudflare Workers and Durable Objects:** Supported for self-hosted cloud deployments. Local-only features (stdio MCP, local lint, OS sandboxes, computer use, host-owned auth) are excluded.
- **Windows:** Not a primary host target yet; OS sandboxes require macOS or Linux.

See the [Platform Matrix](docs/platforms.md) for the full breakdown.

## Documentation

- [Agent Experience](docs/agent-experience.md): the seven-factor methodology behind Po workspace and framework design.
- [Po guides](docs/guide/README.md): day-to-day usage and step-by-step guide to creating a personal Po plugin.
- [Po architecture](docs/architecture.md): high-level system model, scopes, extensions, lifecycle, and interface design.
- [Po framework](docs/framework.md): how folder-based extensions wire backend capabilities and frontend UI.
- [Po development](docs/development/README.md): contributor internals for server scopes, configuration merges, `po sync`, reloads, and extension architecture.
- [Po Brain](docs/brain.md): live capability map and interactive inspector across backend, web, native, prompts, skills, and peers.
- [Security and data boundaries](docs/security.md): approvals, executable inputs, workspace sandboxes, remote access, data, and deletion.
- [Self-hosting](docs/self-hosting.md): Node.js (VPS, Docker, Kubernetes with SQLite or PostgreSQL) and Cloudflare Workers deployment, private access, and release gate.
- [Platform Matrix](docs/platforms.md): capability support across macOS, Linux, Windows, Web, Native, Desktop, and Cloudflare.
- [Reference Catalogs](docs/reference/packages.md): generated package, capability, platform, persistence, and conformance inventories.
- [Reproducible Proof Library](docs/proof/index.md): step-by-step verification guides with failure cases and known limitations.

Questions or feedback? [Join the Po Discord](https://discord.gg/fJmjH4mwu5).

For repository work, read [Contributing](CONTRIBUTING.md). Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## License

Po is maintained by [Agimon](https://agimon.ai/about). Po itself is licensed under the [Functional Source License 1.1, MIT Future License (FSL-1.1-MIT)](https://agimon.ai/po/license): free for any purpose except a Competing Use, and each version converts to MIT two years after release. Only first-party packages under `packages/core/` ship under MIT. Foundations and basic tools use FSL-1.1-MIT. Hosted Po Cloud is proprietary and maintained separately. Check each package's `LICENSE` file and `package.json` for its authoritative license. Third-party components retain their own licenses and notices (see NOTICE files). Versions released prior to this migration remain under the Business Source License 1.1.
