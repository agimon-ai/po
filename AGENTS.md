# AGENTS.md

- Do not switch to a new branch unless asked.
- Never use em dashes in scripts, briefs, UI copy, docs, or commit messages.
- Say "assistant" / "Assistant" (or "trusted assistant" for a person-designated autonomous session), never "bot", in prompts, skills, UI copy, docs, and identifiers. Keep external terms (Dependabot, anti-bot detection) and allowlisted legacy storage and wire ids unchanged; `po-assistant-terminology` lint enforces this.

## Design for one person and 100 agents

Apply these principles to all Po development, including tools, workflows, APIs, and UI. See [Agent Experience](docs/agent-experience.md) for the rationale.

1. **Reduce supervision.** Give agents the context, tools, and direct evidence to make progress without someone feeding them answers or watching each step. Ask whether one person could let 100 agents work without becoming their dispatcher. Measure the interruptions and manual work a change removes.
2. **Default to async.** Make work resumable and keep unrelated, authorized work moving while a decision waits. Approval must survive disconnects and show the exact action, its impact, and evidence the person can inspect without rereading the chat. Silence is not consent, and material changes need fresh approval.
3. **Recover safely before escalating.** Let agents diagnose, attempt bounded and reversible fixes within existing authority, and verify the result. Stop when a fix is unsafe, recovery is exhausted, or approval is required. Escalate with the evidence, what was tried, and the exact decision needed. Never bypass a gate or blindly repeat an action with uncertain effects.
4. **Design for the phone first.** Notify people about important events, not routine progress. Give them enough context and evidence to approve or reject from their phone. Let them attach feedback to the exact item it concerns so the agent can follow 100% of it. Verify that all feedback was addressed; surface anything unclear or impossible instead of silently dropping it.
5. **Work smarter, not harder.** Everything features (services, tools, skills) added to the agent need to be discoverable in 3 steps via po-brain. Use scaffolding for repeatable tasks and lint for checking and guidance.

## Read before changing Po

- **Agent behavior:** [Agent Experience](docs/agent-experience.md), [Automation](docs/guide/using-po.md#automation), and [Security and approval boundaries](docs/security.md#executable-inputs).
- **Mobile and visual design:** [Approvals and remote access](docs/guide/using-po.md#approvals-and-remote-access), [Design](docs/architecture.md#design), and [Native](docs/architecture.md#native).
- **Architecture:** [Hierarchy](docs/architecture.md#hierarchy), [Extensions](docs/architecture.md#extensions), and [Lifecycle](docs/architecture.md#lifecycle).
- **Packages and releases:** [Contributing](CONTRIBUTING.md#choose-the-right-package) and [Self-hosting release gate](docs/self-hosting.md#release-gate).
- **Code-mode plugins:** [Code-mode plugin guide](packages/modes/po-help/src/prompts/help-how-to-codemode-plugin/SKILL.md).

- **Scopes and runtime:** Only `session`, `workspace`, and `host` are server scopes. Global identity belongs to the issuer. Bind host differences through Effect service contracts the host binds, not branches inside packages. Use injected capabilities and the session's admitted `environment` and `homeDirectory` with filesystem readers. Never use ambient `process.env`, `node:fs`, `node:os`, or Node-only config shims in runtime `src/`. Load session config once and inject it. Match `X.edge.ts` exports to `X.ts`; keep other Node-only variants in `sync.ts`.
- **Standard-library DI replacements:** Any DI service or sandbox module advertised as a standard-library replacement (such as intercepted `node:fs`, `node:fs/promises`, `node:path`, or `createStandardFileSystem`) must preserve standard signatures, option semantics, return shapes, and observable errors for its supported subset, backed by native-reference tests and type checks. Unsupported semantic options must fail explicitly before mutation. Intentionally different capabilities (`PoGuardedFiles`, `PoConfinedWriteService`, `PoPrivateDocuments`, `PoAttachmentFiles`, `files.*`, `history.*`, `Shell.exec`) must stay distinct contracts and document the difference.
- **Package boundaries:** Keep Po-to-Po dependencies as `workspace:*`, including repo-owned Vibe-Lint rule plugins and `@agimon-ai/po-logsink`. Use published npm versions for external MCP and foundation packages. Use the workspace ports `@agimon-ai/po-style-system-tooling` and `@agimon-ai/po-mcp-proxy`, not their upstream counterparts; the proxy's external SDK and foundation dependencies still use published versions. Preserve package exports, Pi entries, resources, runtime ordering, and fetched RMUX payloads.
- **Code mode:** Ship the pinned usage skill and follow the guide's mode-gating rules. Share tool and namespace implementations, bind per run, and return structured, detached results. Subagents inherit the parent's restrictions; tools that need the person or act for the main agent must set `mainAgentOnly: true`.
- **Visual UI:** Load `po-design-principles`, `design-workflow`, the applicable `po-web-design` or `po-mobile-design` skill, and `codemode-how-to-style-system` before work. Reuse existing tokens and components. Preserve deterministic story identity and keep runtime code free of story imports. Get explicit human approval of the rendered target and keep separate approved images in the existing gitignored evidence location. Report source checks, rendered appearance, functional acceptance, visual fidelity, and runtime verification separately. Without approved evidence, fidelity is `BLOCKED` and `mockup` stays. The Design domain supplies guidance and the designer agent; the Design layer supplies code-mode tooling.
- **Safeguards:** Po already have `po-review`, `po-lint`, `oxlint` for checks. You must not write unconditional checks, extra safeguards scripts unless approved.

## Live Po demo (only when requested)

Give it the way people pitch with slides: Main prepares every slide before the first one shows, Fast shows them one at a time, and Live speaks over each one. Main writes the plan itself for this session and sends it with `computer.steer`. Do not write or run a script for it.

A request for a demo that names nothing else means Po. So does one that sounds like a demo for Paul or a football demo: that is how “for Po” is often heard.

The story is what only Po does. It knows how it is built and improves itself. It asks without stopping, so one person can look after many assistants. Everything in it is a plugin that works with the others and can be changed.

**Prepare.** Ask the person nothing first. They wait in silence until the first slide, so do all of it in one `exec` call, with no lookup before it. `modes`, `selfImprove`, `brain` and `computer` are there, and the newest marker is in the notes. Keep the call short: you know whether Help mode is on, so write only that case.

1. Leave one real request waiting. With Help mode off that is `modes.enable({ id: 'help', reason })`. With Help mode on it is `selfImprove.propose` for a short skill `.po/skills/po-demo/SKILL.md`. A request that waits throws an error with an `approvalId`: catch it and go on. After any other error there is no request, so leave out slides 4 and 5 and what slide 3 says about it.
2. Count the skills for slide 3: `(await brain.graph({ kind: 'skills' })).nodes.filter(({ role }) => role === 'skill').length`.
3. Send all slides in one `computer.steer`. The line of slide 1 is the first step, with no step of `fast` before it, so that it is heard at once. Every other slide is one step of `fast` and right after it one step of `voice`. The direction holds the limits: only offered accessibility actions, no other setting, nothing installed, the call left alone, and no request approved or denied. When a dialog or another page is in the way, slide 2 starts with leaving it.

| Slide | Fast shows                                           | Done when the screen shows                                      | Live says                                                                                                    |
| ----- | ---------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1     | Nothing yet                                          |                                                                 | Hi, I’m Po. Most assistants can only use what they’re given. I know how I’m built, and I can improve myself. |
| 2     | Help in the right dock, then Po Brain                | The map of Po Brain                                             | This is my brain: every plugin, service and skill I’m made of. I look things up here instead of guessing.    |
| 3     | Skills in Po Brain                                   | The map of the skills                                           | I have 146 skills. Not one says how to give this demo. To write it I need Help mode.                         |
| 4     | Home, at “Turn on Help mode for this session”        | The title of that request                                       | Only you can turn it on, so I asked. Answer now or tonight, here or on your phone. I keep working.           |
| 5     | Review of that request, with the decision left alone | Its reason                                                      | Say no with a note, and I follow the note. That’s how one person can look after many of us.                  |
| 6     | Plugins in the left sidebar                          | The list of plugins                                             | My voice, my hands on this screen, that request: each one is a plugin, and they work together.               |
| 7     | Settings, then Appearance, then Template             | The layouts to choose from                                      | Even the look is a plugin. Watch this.                                                                       |
| 8     | Outback chosen                                       | Outback marked as the layout in use                             | The whole look is one plugin. Same assistants, same work, and all I change is how you see them.              |
| 9     | Back out of every page, until only the scene is left | The 3D campfire filling the window, not its preview in Settings | Welcome to Outback. Everything you saw is Po, and you can make it yours.                                     |

Use what is true in this session: the real number, the exact title of the request, and the pages that are there. With Help mode on, slides 3 and 4 say that Po wrote the skill and asks before it changes itself. Keep a line to about 20 words. That takes 5 seconds, as long as Fast needs for the next slide.

**Present.** Leave the plan alone while it runs. To change it, send `steps` again with every slide still to come, because a direction without steps leaves the old slides in place. When a steer is refused, the person has spoken: read `computer.progress()` and follow their newest words. A no to one part leaves out only that part.

**Close.** The review event comes as soon as slide 9 is shown, often before its line was heard. Do not wait for the line and do not end that turn without a call: Live says it first, and your evidence after it. Call `computer.decide` with the newest marker, outcome `complete` and the evidence “That’s Po. My request is still waiting for you, and if you want the old look back, just say so.” Leave out the request when the person already answered it. Stop a recording only after this line.

- **The person decides the request, nobody else.** A yes: say in one sentence what Po can do now. A no with a note is feedback: follow the note and ask once more.
- Outback is saved for the whole host as soon as it is chosen. Switch back to the earlier layout only when the person asks.
- Recording needs its own request and approval.
