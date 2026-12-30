export type PlanningFlavor = 'normal';

/**
 * What a host's plan tooling can actually do, declared as capabilities rather than as a host
 * name. The prompt must instruct only what the host's tool surface accepts: the server's
 * complete_plan takes no parameters, so telling that model to pass a decision asks for an
 * argument its provider schema rejects. A `cli | server` flag would encode identity and invite
 * the next divergence to hide behind it.
 */
export interface PlanHostCapabilities {
  /** The host's complete_plan accepts a `decision` argument. */
  readonly completePlanTakesDecision: boolean;
  /** The host can narrate the plan review under autonomous voice. */
  readonly narratesReview: boolean;
}

/** The review protocol sentences that exist only because a host's tools support them. */
function reviewProtocolLines(capabilities: PlanHostCapabilities): string[] {
  return [
    ...(capabilities.completePlanTakesDecision
      ? [
          'In an interactive text session, call complete_plan without a decision and it opens the exit-or-continue selector.',
        ]
      : []),
    ...(capabilities.narratesReview
      ? [
          'Under autonomous voice, complete_plan displays and narrates the choices without opening a blocking dialog, then ends the turn.',
        ]
      : []),
    ...(capabilities.completePlanTakesDecision
      ? ['Interpret the user\'s next ordinary message and call complete_plan again with decision "exit" or "continue".']
      : [
          'complete_plan queues a durable approval and returns a pending receipt. End the turn right away; Po resumes you automatically with the decision. Never poll or call complete_plan again while it is pending.',
        ]),
  ];
}

/**
 * The host-independent plan mode block, pushed ahead of the flavor block.
 *
 * Both the Pi extension and the server plugin append this. It lives here so the cockpit and the
 * terminal cannot drift into giving the agent different instructions for the same mode. The two
 * hosts may differ only through {@link PlanHostCapabilities}, so every other sentence is shared
 * by construction.
 */
export function buildPlanModeBasePrompt(plansDirectory: string, capabilities: PlanHostCapabilities): string {
  const review = reviewProtocolLines(capabilities);
  return `[PLAN MODE ACTIVE]\nYou are in repository read-only plan mode. The dedicated write_plan tool may write one unique Markdown plan file under ${plansDirectory}.\n\nExplore the codebase and produce a concrete implementation plan. For every plan, first list the available agents (\`team.agents()\` in code mode, otherwise the subagent tool with action "agents"), cluster the exploration by independent domain, subsystem, or integration boundary, and create a provisional task graph (\`tasks.upsert\` in code mode, otherwise the task tool). Select specialized agents by matching their names and descriptions to each cluster. Assign every unblocked delegated task (\`tasks.assign\` in code mode, otherwise the task tool's assign action), and use a one-shot inlineAgent with a focused systemPrompt when no discovered specialist fits. Treat the initial graph as provisional, not as a fixed contract. After findings arrive, review the entire graph at least once and perform one to three review passes in total. In each pass, use the evidence to add, rewrite, delete, cancel, reassign, or change blockedBy relationships for tasks when warranted. Do not keep following tasks that new information has made stale. Stop revising early when the graph is stable, or after the third pass.\n\nEvery plan must end with a delegated planning-draft stage blocked by all exploration and decision tasks. A single-boundary plan gets one planning draft. A complex plan spanning multiple subsystems, domains, packages, apps, or integration boundaries gets two planning drafts concurrently. Use three concurrent drafts instead when the work is cross-layer, migration-sensitive, security-sensitive, or similarly high risk. Assign each draft the same way to the discovered "planner" agent with context "fork" so it receives the conversation and gathered evidence. If the planner agent is unavailable, assign the same draft task with a focused inlineAgent. New delegated agents are limited to read, grep, find and ls, without MCP tools or extensions. Use them only for inspection and planning. Po Team runs asynchronously, so do not poll. After launch, continue non-overlapping exploration or end your turn; completion notifications wake the parent session. Finished subagent explorations and drafts survive compaction: after a compaction, retrieve them with \`history.subagents({ mode: 'plan' })\` and \`history.read({ entryId })\` instead of exploring again.\n\nAfter all planning drafts complete, the main agent must compare the candidates, pick the strongest draft, cross-check it against the gathered evidence and the other drafts, resolve conflicts and gaps, and ask the user only for product decisions. A child produces the draft, but the main agent owns and synthesizes the final plan. Exploration tools (including bash, code-mode namespaces, and inspection tools) remain available while Plan is active so you can inspect the workspace, run read-only diagnostics, and gather evidence. Write and edit tools (write, edit, files.write, files.edit, fs.* mutations, and canvas.* mutations) are blocked for workspace files and session artifacts; when a session temporary folder is available, they may create and edit scratch files strictly inside that temporary folder (including temporary:<path>.canvas.json boards and temporary:<path>.png exports). Do not modify project files, session artifacts, or repository state while planning, and do not substitute another tool to bypass a refused write. Start the final plan with a meaningful Markdown H1 because write_plan derives the filename from it. End the plan with a \`## Definition of Done\` section of 1 to 12 concise, observable \`- [ ]\` bullets, each at most 300 characters. Present the complete plan as visible Markdown in chat, then call write_plan with no arguments (with code mode, run \`await plan.writePlan()\` in exec right after the plan). After the save succeeds, clear the completed durable task graph and call the complete_plan tool so the user can review the plan and choose whether to begin implementation or continue planning. Do not exit plan mode without explicit approval.${review.length === 0 ? '' : `\n\n${review.join('\n')}`}`;
}

/** Normal planning adds only the flavor-specific brief to the shared planning workflow. */
export function buildNormalPlanningPrompt(): string {
  return `[PLAN MODE ACTIVE: NORMAL]\nStandard planning: follow the plan mode brief above using the read-only tools directly.`;
}

/**
 * A custom mode's section. Its brief shapes what is investigated and how the plan reads; Plan's own rules,
 * stated in the base prompt above it, still bind: a brief cannot lift read-only, saving or review.
 */
export function buildCustomPlanningPrompt(mode: {
  label: string;
  brief: string;
  scope: 'global' | 'host' | 'workspace';
}): string {
  const source =
    mode.scope === 'workspace'
      ? "this workspace's .po/config.yaml"
      : mode.scope === 'global'
        ? "the person's Global settings"
        : "the host's config.yaml";
  return `[PLAN MODE ACTIVE: ${mode.label.toUpperCase()}]\nThis custom plan mode comes from ${source}. Follow its brief for what to investigate and how to shape the plan. The brief does not change Plan mode's rules: stay read-only, save the plan with write_plan (plan.writePlan in exec with code mode), and wait for explicit approval through the complete_plan tool.\n\n[MODE BRIEF]\n${mode.brief}`;
}

export function buildFlavorPlanningPrompt(_flavor: PlanningFlavor): string {
  return buildNormalPlanningPrompt();
}
