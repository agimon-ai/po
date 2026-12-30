# Agent Experience

## Introduction

You ask an agent to update a settings screen and step away for lunch. Before you finish eating, it pings you to ask how to start the app, asks for a screenshot because it cannot see the page it just changed, and brings back a layout you rejected yesterday in another chat. Instead of reviewing finished work, you end up staying online to fill in what the product left out.

**Agent Experience (AX) is the design of an agent's working environment and a person's collaboration with it.** We treat them as one discipline because every gap in the agent's environment becomes manual work for the person.

This document defines a methodology for building agent-first software and workspaces that:

- Give agents a clear map of their environment, minimizing setup questions and guesswork;
- Provide direct ways to inspect and verify work instead of asking a person to check each step or send screenshots;
- Encode settled decisions in templates and automated checks so conventions are not re-derived on every task;
- Attach plans, drafts, and feedback to shared objects instead of burying them in chat transcripts;
- Recover safely from routine failures within existing authority, and escalate clean decisions when blocked;
- Decouple human control from human presence so approvals survive interruptions and can be made from a phone;
- Keep defaults replaceable and allow the environment to evolve only through explicit, reversible approval.

The methodology applies to any tool, workflow, API, or interface built for agents and the people who direct them. Most of these factors ship in Po today, while some broader areas remain under active development (see [Implementation status in Po](#implementation-status-in-po)).

## Background

User Experience (UX) asks how a person operates a product directly. Agent Experience asks how a person directs, reviews, and stays in control of work that an agent carries across time.

A stronger model alone does not solve this. When a workspace lacks shared state, direct inspection tools, or asynchronous approvals you can answer later, better reasoning only gets you so far: the person still has to step in and bridge the gap.

Our scaling test is straightforward: one person should be able to let 100 agents work without constant supervision. Any design that requires a person to stay online, repeat settled conventions, or reconstruct fifty messages to approve a single action fails that test.

## Who should read this document?

Engineers and designers building tools, workflows, APIs, or interfaces in Po. Teams designing agent workspaces where people delegate real work and still need clear control.

## The Seven Factors

- **[I. Capability map](#i-capability-map):** Keep the active toolset small, and make everything else discoverable from the environment
- **[II. Direct evidence](#ii-direct-evidence):** Give the agent direct ways to inspect and verify its own work
- **[III. Settled conventions](#iii-settled-conventions):** Encode repeated decisions in templates and checks, not prose alone
- **[IV. Shared objects](#iv-shared-objects):** Attach plans, drafts, and feedback to the work itself, not chat transcripts
- **[V. Bounded recovery](#v-bounded-recovery):** Diagnose and retry safely within existing authority, and escalate with the exact decision and evidence needed
- **[VI. Async approval](#vi-async-approval):** Decouple human control from human presence
- **[VII. Replaceable, evolvable setup](#vii-replaceable-evolvable-setup):** Keep defaults replaceable, and gate environment changes behind approval and rollback

---

### I. Capability map

**Keep the active toolset small, and make everything else discoverable from the environment.**

An agent's working setup consists of the tools, skills, modes, and services available to it. A common mistake is to load every tool and every manual into every session up front. Overlapping tools force extra choices, undocumented dependencies force guessing, and oversized prompts turn finding the right instruction back into a problem the agent or the person has to solve.

The opposite mistake is hiding capabilities without a discovery path. When a task needs a tool or extension that is not currently active, an agent without a map either stalls or asks the person what is installed.

An AX-compliant environment keeps the active toolset focused while exposing a single, queryable map of both active and available capabilities. Guidance lives beside each capability and loads on demand, explaining when to use it and when to ask for permission. In Po, both the agent and the person can read the same runtime map to see what is installed, what is available to turn on, and how pieces connect. When an inactive capability is needed, the agent requests approval to enable it rather than asking the person to explain the setup.

**Litmus test:** If the environment already holds the answer to a setup question, the agent should be able to find it in a few steps without asking a person.

### II. Direct evidence

**Give the agent direct ways to inspect and verify its own work.**

An agent that cannot observe the result of its changes has to guess or ask a person to check for it. This is most visible in UI work: a screen often sits behind a login, several navigation steps, and specific data. Asking a person to navigate there, take a screenshot, and paste it into chat adds manual work for every edit.

Relying on manual inspection for routine verification is a violation of this factor. An agent should have direct access to the same evidence a developer uses: self-contained UI previews that render a screen in isolation, real browser or simulator sessions where needed, structured command logs, and focused automated tests. A preview proves only the state it renders, so full-application testing remains separate work, but the agent can verify its own changes before asking a person to review them.

**Litmus test:** Can the agent verify that its change works and looks right without asking a person to run a command or send a screenshot?

### III. Settled conventions

**Encode repeated decisions in templates and checks, not prose alone.**

Teams accumulate rules about how packages are structured, how code is wired, and which patterns are allowed. Writing those rules only in documentation is fragile: a rule in a document works only if the agent remembers to open that document at the right time. Even when an agent infers a convention correctly from neighboring files, that effort is wasted. When it infers a plausible variation that is slightly wrong, a person pays for it during review.

Once a decision is settled, it belongs in the workflow itself. Scaffolding templates capture how new packages, tools, or documents should be created so the agent starts from the chosen structure. Automated lint and review checks surface applicable rules at the moment files are read or edited, alongside explicit checks for edits made outside normal hooks.

**Litmus test:** If a reviewer has corrected the same convention twice, is it now enforced by a template or an automated check?

### IV. Shared objects

**Attach plans, drafts, and feedback to the work itself, not chat transcripts.**

Chat is a poor home for structured review. A person reviewing a document wants to point to the paragraph that is wrong. Someone reviewing a screen wants to mark the region that feels crowded. Asking either person to translate that into a long text prompt adds work and loses precision.

The same problem applies to plans and decisions. A plan that exists only inside a long conversation eventually becomes the person's job to reconstruct. Dumping every message into storage does not fix this either: the agent must be able to retrieve settled decisions, and the person must be able to inspect and correct them directly.

An AX-compliant workspace centers on shared objects: documents, screens, spreadsheets, visual boards, plans, and saved artifacts that both the person and the agent reference directly. Feedback stays attached to the exact item it concerns, and revisions show what changed. When feedback is attached, the agent verifies that every item was addressed and explicitly surfaces anything unclear or impossible instead of silently dropping it.

**Litmus test:** Can a person point directly at the item they want changed without translating their feedback into a paragraph of chat instructions?

### V. Bounded recovery

**Diagnose and retry safely within existing authority, and escalate with the exact decision and evidence needed.**

An agent should make steady progress on authorized work without stalling on trivial errors or requiring someone to watch each step. Equally, it must never silently push past a safety boundary when something goes wrong.

When a step fails, the agent should inspect the failure directly through logs, traces, and command output, attempt bounded and reversible fixes within its existing authority, and verify the result. It must stop immediately when a fix is unsafe, recovery attempts are exhausted, or human approval is required. Bypassing a gate or blindly repeating an action with uncertain side effects is a violation of this factor.

When escalation is necessary, the agent should hand the person a clear decision rather than a raw trail to investigate. A complete escalation states the exact blocker or proposed action, its impact, the evidence gathered, what was already tried, and the specific choice needed. Routine checks and normal progress should stay quiet so notifications signal only events that need human judgment.

**Litmus test:** Can a person make the call from the escalation alone without retracing the agent's steps?

### VI. Async approval

**Decouple human control from human presence.**

A person who must stay online to stay in control has only delegated part of the job. They remain on call whenever the agent reaches a boundary. Anthropic's [article on always-on agents](https://claude.com/resources/articles/building-always-on-agents) separates being available from running continuously. The same separation applies to the person: staying in control should not require staying present.

Consider a weekly report. The agent prepares the draft and proposed recipients, then leaves that decision waiting for review. Unrelated, authorized work continues in the meantime. When the person returns, whether at a desk or on a phone, they see exactly what will be sent and to whom, and approve or reject it.

For async approval to remain trustworthy, four rules hold strictly:

1. **Persistence:** The proposed action, its supporting evidence, and its pending state survive disconnects and restarts.
2. **Exact binding:** Approval applies only to the exact action reviewed. If content, recipients, or scope change before execution, a fresh decision is required.
3. **No implied consent:** Silence grants nothing. A pending request never auto-approves on timeout.
4. **Phone-ready context:** The approval view carries all evidence needed to decide on a small screen.

**Litmus test:** If approving an action requires reading fifty chat messages, the approval view has failed.

### VII. Replaceable, evolvable setup

**Keep defaults replaceable, and gate environment changes behind approval and rollback.**

Delegation, review habits, and risk tolerance vary by person and team. Any product's built-in defaults are only a starting point. Treating the default workflow, toolset, or interface as fixed forces people to work around the product.

Po packages capabilities, workflows, modes, and web and native interfaces as modular layers and plugins so teams can swap or extend how the agent works and how work is presented beyond prompt tweaks or color themes.

Over time, an agent that keeps hitting the same gap is also in a good position to propose an improvement: adding a skill, recording a preference, or turning a repeated procedure into a workflow. Allowing the agent to modify its own environment silently is a violation of this factor, because a helpful local fix can unintentionally alter behavior elsewhere or expand access beyond what the person intended. Every proposed setup change must go through explicit approval that shows the exact diff, the gap it closes, how to verify it, and how to roll it back cleanly.

**Litmus test:** Can a person inspect, approve, and cleanly reverse any change the agent proposes to its own setup?

---

## Implementation status in Po

Many of these factors ship in Po today: the runtime capability map and on-demand skills (`packages/modes/po-help`), UI story previews (`layers/dev/po-style-system`), browser and simulator inspection (`layers/web/po-browse`, `layers/dev/po-ios`), scaffolding templates (`packages/foundations/po-scaffold`), in-process lint and review checks (`layers/dev/po-lint`, `packages/foundations/po-review`), saved plans (`packages/modes/po-plan`), failure logs (`packages/tooling/po-logsink`), asynchronous approvals and phone review (`packages/foundations/po-approval`, `packages/foundations/po-remote`), plugin-replaceable web and native interfaces, and approval-gated plugin activation and prompt overrides. Broader areas remain under active development: unified commenting and revision tracking across every shared object type, consistent bounded recovery across every tool, continuing unrelated work inside the same session while an approval waits, and general-purpose setup proposals with automatic rollback.
