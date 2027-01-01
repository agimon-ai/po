---
name: codemode-how-to-team
description: 'Use @agimon-ai/po-team: queue team messages by default, start, steer only when urgent, and stop subagents, hand off work, resume a finished run or start fresh for an unbiased review, message team members over intercom within budget, await inline agents with team.run, and inspect native team members and tracked runs.'
---

# Use Team

There is no `team.list()`. Choose what to list:

- Tracked runs: `team.runs()`. Native members in this session: `team.members()`.
- Agent catalog: `await team.agents()`. Detailed status: `await team.status()` (both main agent only).

The two snapshots take no arguments and return arrays synchronously. Use array methods directly, not `.then()` or `.catch()`. When combining runs with history, await only the history read:

```ts
const runs = team.runs();
const past = await history.subagents({ mode: 'plan' });
return { tracked: runs.length, previous: past.items.length };
```

Po Team runs subagents for this session. While code mode can show the `team` namespace, it replaces the `subagent` and `intercom` tools: those tools leave your tool list and their actions are `team` members. Use `team.run` for one awaited inline agent and `team.start` for persistent background runs. The namespace also reads their state, so a script can inspect many runs at once and return only what matters.

```ts
const runs = team.runs();
return runs
  .filter((run) => run.status === 'failed' || run.error)
  .map(({ runId, agent, summary, error }) => ({ runId, agent, summary, error }));
```

- `team.members()` lists the native members of this session: the main agent and its subagents, each with the `task` it carries. These are not peer sessions.
- `team.runs()` lists tracked runs with `status`, `summary`, `error`, `tokens`, `cost` and `toolCount`. A finished run drops off 10 minutes after you acknowledge it, so read what you need from it first.
- Both calls are synchronous and read-only. Hand work to a subagent through the `tasks` namespace when it belongs on the task list.
- A running subagent that needs you asks over intercom: read its questions with `team.pending()` and answer with `team.reply`. Otherwise let running work finish; do not interrupt it.
- Return a short summary, not the whole run list. Nothing is printed unless the script returns it.

## Start, steer and message

Steering interrupts the recipient's active turn and may disrupt its in-progress task. Use default queued delivery unless the work cannot safely wait. Native `team.send`, `team.ask` and `team.reply` (or intercom send, ask and reply) queue by default, independently of network digests. Only pass `urgent: true` to interrupt, or use `team.steer` to redirect a run. Reminders and completion reports queue too.

```ts
const names = (await team.agents()).map((agent) => agent.name);
if (!names.includes('reviewer')) return names;
const started = await team.start({
  requests: [{ agent: 'reviewer', task: 'Review packages/core for unused exports. Report file:line evidence.' }],
});
return started.text;
```

- `team.agents()` returns an array of available agents. Pass `{ name }` for one matching agent. The array also exposes `.text` and `.details` for existing scripts.
- `team.start`, `team.status`, `team.steer` and `team.stop` are subagent actions. `team.send`, `team.ask`, `team.reply` and `team.pending` are intercom actions. Each takes the tool fields without `action`, returns `{ text, details }` and throws on failure.
- All of them are main-agent-only: a subagent's call throws and nothing runs. Errors may name the old tool call, such as `subagent({"action":"status"})`; use the matching member.
- A started run returns its ID at once. Completion arrives later as a message, so end your turn rather than polling `team.status`. Do not start the same work again; send updates to the existing run instead.
- Messages to other sessions go through `network.send`, `network.ask` and `network.reply`, not `team.send`.

## Hand off, resume, or start fresh

| Situation                                                                    | Use                                                                                                                     |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Follow-up, fix or re-review on a run's own work, or recovery after a timeout | Resume: `team.steer({ id, message })` for a background run, `team.run({ resumeRunId, task })` for an awaited inline run |
| Independent review of work another agent or you produced                     | Fresh (the default): `team.start({ requests: [{ agent, task, context: 'fresh' }] })`                                    |
| New work that needs your conversation history                                | Fork: `context: 'fork'` on a `team.start` request or `tasks.assign`                                                     |

- Resuming keeps the child's cached context, so a follow-up is fast and cheap. A fresh run sees only its brief, so put the files, findings and acceptance criteria in the task.
- Resuming a finished run works only on hosts that keep runs. A local host keeps the newest 8 finished runs in this session; internal lint reviews do not count. A Cloudflare host cannot resume finished runs: start a new run and pass the earlier result in the task.
- A failed resume never starts fresh on its own. Read the error and choose.

## Talk, don't chat

- Intercom allows 6 messages and 2 asks per sender and recipient in any 10 minutes. Replies to an open question and retries of the same message are free.
- Every intercom message interrupts the recipient at once. Fold follow-ups into one message, and prefer letting a teammate finish its work.
- A teammate that has finished cannot receive messages. Give it follow-up work with `team.steer({ id, message })` on hosts that resume runs.
- Subagents report results in their final answer, not over intercom.
- `@agimon-ai/po-network` is host routing. Agent messaging between sessions is the `network` namespace from `@agimon-ai/po-session`.

## Await inline agents

```ts
const phases = [];
for (const phase of items[0].phases) {
  const result = await team.run({
    systemPrompt: phase.systemPrompt,
    task: phase.task,
    model: phase.model, // provider/model:high sets thinking effort
    timeoutMs: phase.timeoutMs,
  });
  phases.push({ name: phase.name, ...result });
  if (result.status !== 'completed') break;
}
return phases;
```

- `team.run` resolves when the child finishes and cleanup is acknowledged, not when it starts. It always returns `{runId?, status, output, error?}`. `output` is final assistant text. Check `status`: `completed`, `failed`, or `stopped`. Failures are data, not exceptions.
- Timeout defaults to 30 minutes and accepts positive integer milliseconds up to 2 hours. Timeout, code-mode cancellation and session disposal stop owned children before returning. The awaiting script itself does not survive a restart: retry from saved artifacts.
- When a resumed `dynamicWorkflow` step calls `team.run` again with the same system prompt, task and model as its interrupted execution did, the call continues that earlier run's conversation instead of starting over. It starts fresh when the asks differ or the host no longer keeps the earlier run (only its newest finished runs stay resumable).
- Await phases sequentially within each asset. Use Mastra `foreach` with concurrency 3 to bound live assets. Planner start concurrency alone does not bound live children.
- For long fan-out use `exec({ code, background: true })`, return the aggregate results, end your turn, and wait for its one completion message. There is no completion wake per child and no polling loop.
- Callbacks must catch unexpected errors and return structured failures. The code-mode membrane absorbs thrown/rejected callbacks, so throws are not a reliable workflow error channel.
- Awaited agents inherit permitted tools and skills. With code mode they use child-scoped `discover` and foreground `exec`, not your scripts or namespaces. They cannot delegate, use intercom or start background scripts. These limits also apply on resume.
- Children write artifacts and evidence only. The parent owns workflow complete/fix/fail decisions and bookkeeping. `WORKFLOW_DECISION_FILE` is stripped from child environment as a guard, not a filesystem sandbox.
- Direct `subagent` inline agents get the same tools as a named agent without a `tools:` list. Pass `inlineAgent.tools` to limit either kind, for example `['read', 'grep', 'find', 'ls']` for a read-only explorer.

## What an ordinary subagent can use

An agent file’s `tools:` list names permitted operations, not extra grants. With code mode, a read-only explorer listing `read`, `grep`, `find` and `ls` uses `discover` and `exec` for `files.read`, `files.grep`, `files.find` and `files.ls` in its own working directory instead of direct file tools. Without code mode it uses the direct tools. Parent restrictions, including plan mode, and `mainAgentOnly` filtering still apply.

## Session coordination

Load @skill:codemode-how-to-network to message sessions through `network.send`, `network.ask` and `network.reply`, and @skill:codemode-how-to-session for `sessions.list` and coordinator starts through `sessions.start`. While code mode is bound, `intercom` reaches only your team and refuses sessions. Use Team for delegation and native team coordination.
