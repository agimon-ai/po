import { expect, test } from '../support/cockpit';
import {
  appendRunJournal,
  journalEntry,
  runThread,
  removeRunsScope,
  publishRunStatuses,
  setTeamRunsTempRoot,
  writeAgentDefinition,
  writeRunJournal,
  writeRunStatus,
} from '../support/subagentRuns';

// The fixture's first session is always 's1'; its po-team scope is global
// per session id, so every test starts and ends with it clean. That same
// global scope is why this file cannot run its tests in parallel workers:
// they would write into and wipe each other's fleet.
// The subagents tab is po-team's plugin now, so this suite serves the
// synced-style bundle the Playwright global setup built.
test.use({ assets: 'synced', template: 'po-template-advanced' });
test.describe.configure({ mode: 'serial' });
test.beforeEach(({ cockpit }) => {
  cockpit.session.setChildThreadResolver((runId) => runThread(cockpit.session.id, runId));
  setTeamRunsTempRoot(cockpit.teamTemp, (sessionId, payload) =>
    cockpit.publishSessionEvent('subagent_runs', sessionId, payload),
  );
  removeRunsScope('s1');
});
test.afterEach(() => removeRunsScope('s1'));

test('shows the session fleet in the subagents tab', async ({ page, cockpit }) => {
  const now = Date.now();
  // The card and the sheet both work off the run's own transcript now, so
  // run-a needs a journal and a status that names it.
  const journalA = writeRunJournal('s1', 'run-a', [
    journalEntry('d1', { role: 'user', content: [{ type: 'text', text: 'Review the diff before the cut.' }] }),
    journalEntry('d2', {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading the hub adapter first.' },
        { type: 'toolCall', id: 'call-d', name: 'read', arguments: { path: 'src/adapters/server/headlessHub.ts' } },
      ],
    }),
  ]);
  writeRunStatus('s1', {
    sessionFile: journalA,
    version: 1,
    runId: 'run-a',
    agent: 'reviewer',
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: 'Review the diff before the cut.',
    cwd: '/workspace/po',
    currentTool: 'working: reading the hub adapter',
    toolCount: 3,
  });
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-b',
    agent: 'package-dev',
    state: 'completed',
    startedAt: now - 180_000,
    endedAt: now - 120_000,
    lastUpdate: now - 120_000,
    task: 'Count the markdown files.',
    cwd: '/workspace/po',
    summary: 'Total: 1,652 files.',
    toolCount: 4,
    tokens: 85_380,
  });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  await expect(page).toHaveURL(/\/session\/s1\/subagents-fleet$/);
  await expect(page.getByTestId('run-card-run-a')).toHaveAttribute('data-run-state', 'running');
  await expect(page.getByTestId('run-card-run-b')).toHaveAttribute('data-run-state', 'done');
  await expect(page.getByTestId('run-card-run-b')).toContainText('4 tools');
  await expect(page.getByTestId('subagents-tally')).toHaveText('1 running · 1 done · 0 failed');
  // The card body is the run's own conversation, not a flattened tail: the
  // same timeline the main session draws, tool cards and all.
  const cardThread = page.getByTestId('run-card-run-a').getByTestId('thread-timeline');
  await expect(cardThread.getByTestId('entry-assistant')).toContainText('Reading the hub adapter first.');
  await expect(cardThread.getByTestId('entry-tool')).toHaveAttribute('data-tool-name', 'read');

  // Details is in the card's menu, and it opens over the grid rather than
  // beside it.
  await page.getByTestId('run-menu-run-a').click();
  await page.getByTestId('run-detail-run-a').click();
  await expect(page.getByTestId('run-sheet')).toBeVisible();
  await expect(page.getByTestId('sheet-agent')).toHaveText('reviewer');
  await expect(page.getByTestId('sheet-task')).toContainText('Review the diff before the cut.');
  await expect(page.getByTestId('run-sheet').getByTestId('thread-timeline')).toHaveCount(0);
  await page.locator('[data-slot="sheet-overlay"]').click({ position: { x: 8, y: 8 } });
  await expect(page.getByTestId('run-sheet')).toBeHidden();

  await page.getByTestId('run-menu-run-a').click();
  await page.getByTestId('run-detail-run-a').click();
  await expect(page.getByTestId('run-sheet')).toBeVisible();
  await page.getByTestId('run-sheet').getByLabel('close the run detail').click();
  await expect(page.getByTestId('run-sheet')).toBeHidden();

  // The finished run's report is a sheet fact, not a card one.
  await page.getByTestId('run-menu-run-b').click();
  await page.getByTestId('run-detail-run-b').click();
  await expect(page.getByTestId('sheet-summary')).toContainText('Total: 1,652 files.');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('run-sheet')).toBeHidden();

  // The card itself is the way into the run's own thread.
  await page.getByTestId('run-open-card-run-a').click();
  await expect(page).toHaveURL(/\/session\/s1\/subagents-run-run-a$/);
  await expect(page.getByRole('region', { name: 'reviewer' }).getByRole('heading', { level: 2 })).toHaveAccessibleName(
    'reviewer #a',
  );

  await page.getByTestId('tab-conversation').click();
  await expect(page.getByTestId('timeline-empty')).toBeVisible();
});

test('a run started while watching appears live', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  await expect(page.getByTestId('subagents-empty')).toBeVisible();

  writeRunStatus('s1', {
    version: 1,
    runId: 'run-live',
    agent: 'doc-writer',
    state: 'queued',
    startedAt: Date.now(),
    lastUpdate: Date.now(),
    task: 'Draft the notes.',
    cwd: '/workspace/po',
  });

  await expect(page.getByTestId('run-card-run-live')).toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId('run-card-run-live')).toHaveAttribute('data-run-state', 'queued');
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.setBackgroundWorkActive(true);
  cockpit.session.emit({ type: 'agent_settled' });
  const railStatus = page.getByTestId('session-card-s1').getByTestId('session-status');
  await expect(railStatus).toHaveText('running');

  writeRunStatus('s1', {
    version: 1,
    runId: 'run-live',
    agent: 'doc-writer',
    state: 'completed',
    startedAt: Date.now() - 1000,
    endedAt: Date.now(),
    lastUpdate: Date.now(),
    task: 'Draft the notes.',
    cwd: '/workspace/po',
  });
  await expect(page.getByTestId('run-card-run-live')).toHaveAttribute('data-run-state', 'done');
  // The parent still owns completion delivery after the fleet marks the child done.
  await expect(railStatus).toHaveText('running');
  cockpit.session.setBackgroundWorkActive(false);
  await expect(railStatus).toHaveText('done');
});

const LONG_TASK =
  'Review the current working tree diff in /workspace/po, with special attention to packages/clients/po-web. Inspect all modified and untracked files using git diff, git status, and source context. Look for concrete defects, regressions, contract violations, missing edge cases, and test issues.';

test('a long prompt truncates inside the card instead of widening the grid', async ({ page, cockpit }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const now = Date.now();
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-wide',
    agent: 'po-reviewer',
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: LONG_TASK,
    cwd: '/workspace/po',
    currentTool: `working: ${LONG_TASK}`,
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  const card = page.getByTestId('run-card-run-wide');
  await expect(card).toBeVisible();

  // Later plugins' base utilities must not override the grid's container variant.
  const grid = page.getByTestId('subagents-grid');
  await expect(grid).toHaveCSS('grid-template-columns', /^\S+px \S+px$/);
  const [cardBox, gridBox] = await Promise.all([card.boundingBox(), grid.boundingBox()]);
  expect(cardBox).not.toBeNull();
  expect(gridBox).not.toBeNull();
  expect(cardBox!.width).toBeLessThanOrEqual(gridBox!.width + 1);
  const overflows = await page
    .getByTestId('subagents-panel')
    .evaluate((panel) => panel.scrollWidth > panel.clientWidth + 1);
  expect(overflows).toBe(false);
});

test('stop asks the runtime and clear hides a finished run', async ({ page, cockpit }) => {
  const now = Date.now();
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-stop',
    agent: 'reviewer',
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: 'Review the diff.',
    cwd: '/workspace/po',
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();

  let stopReply: { status: number; body: unknown } = {
    status: 409,
    body: { code: 'run_not_active', error: 'This run is not active.' },
  };
  await page.route('**/api/workspaces/*/sessions/s1/plugins/team/stop', (route) =>
    route.fulfill({ status: stopReply.status, contentType: 'application/json', body: JSON.stringify(stopReply.body) }),
  );
  const stopRequest = () =>
    page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/sessions/s1/plugins/team/stop'),
    );

  // A refused stop rolls back and says why, so the control is usable again.
  let requested = stopRequest();
  await page.getByTestId('run-stop-run-stop').click();
  await expect(page.getByTestId('run-stop-run-stop')).toHaveText('Stop reviewer #stop?');
  await page.getByTestId('run-stop-run-stop').click();
  expect((await requested).postDataJSON()).toEqual({ runId: 'run-stop' });
  await expect(page.getByTestId('run-stop-error-run-stop')).toHaveText('Stop was not submitted.');
  await expect(page.getByTestId('run-stop-run-stop')).toHaveText('Stop');
  await expect(page.getByTestId('run-stop-run-stop')).toBeEnabled();

  // An accepted stop goes straight to the session host, never as a parent prompt.
  stopReply = { status: 200, body: { requestId: 'stop-1' } };
  requested = stopRequest();
  await page.getByTestId('run-stop-run-stop').click();
  await expect(page.getByTestId('run-stop-run-stop')).toHaveText('Stop reviewer #stop?');
  await page.getByTestId('run-stop-run-stop').click();
  expect((await requested).postDataJSON()).toEqual({ runId: 'run-stop' });
  await expect(page.getByTestId('run-stop-error-run-stop')).toHaveCount(0);
  // The click is a request; the card waits for the run's own word.
  await expect(page.getByTestId('run-stop-run-stop')).toHaveText('Stopping…');
  await expect(page.getByTestId('run-stop-run-stop')).toBeDisabled();
  // Acting through the card must not open the detail sheet.
  await expect(page.getByTestId('run-sheet')).toBeHidden();

  writeRunStatus('s1', {
    version: 1,
    runId: 'run-stop',
    agent: 'reviewer',
    state: 'stopped',
    startedAt: now - 60_000,
    endedAt: now,
    lastUpdate: now,
    task: 'Review the diff.',
    cwd: '/workspace/po',
  });
  await expect(page.getByTestId('run-card-run-stop')).toHaveAttribute('data-run-state', 'stopped', { timeout: 5000 });

  await page.getByTestId('run-clear-run-stop').click();
  await expect(page.getByTestId('run-card-run-stop')).toBeHidden();
  await expect(page.getByTestId('subagents-empty')).toBeVisible();
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toEqual([]);
});

test('guidance from the agent tab goes straight to the run, never to the parent prompt', async ({ page, cockpit }) => {
  const now = Date.now();
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-steer',
    agent: 'reviewer',
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: 'Review the diff.',
    cwd: '/workspace/po',
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  await page.getByTestId('run-open-card-run-steer').click();
  await expect(page).toHaveURL(/\/session\/s1\/subagents-run-run-steer$/);

  let reply: { status: number; body: unknown } = { status: 200, body: {} };
  await page.route('**/api/workspaces/*/sessions/s1/plugins/team/steer', (route) =>
    route.fulfill({ status: reply.status, contentType: 'application/json', body: JSON.stringify(reply.body) }),
  );
  const steerRegion = page.getByRole('region', { name: 'reviewer' });
  const guidanceStatus = steerRegion.getByRole('status').and(page.locator(':not([data-testid="thread-loading"])'));
  const input = steerRegion.getByRole('textbox', { name: 'Guide reviewer #stee…' });
  const submit = steerRegion.getByRole('button', { name: 'Send' });
  const send = async (message: string): Promise<void> => {
    const requested = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/sessions/s1/plugins/team/steer'),
    );
    await input.fill(message);
    await submit.click();
    expect((await requested).postDataJSON()).toEqual({
      runId: 'run-steer',
      message,
      liveOnly: true,
      expectedRunId: 'run-steer',
    });
  };

  reply = {
    status: 200,
    body: { requestId: 'q1', index: 0, state: 'delivered', message: 'Native child accepted the steer request.' },
  };
  await send('check the edge case first');
  await expect(input).toHaveValue('');
  await expect(guidanceStatus).toHaveCount(0);

  // A refusal, from the run or from the host, keeps the guidance and says why.
  reply = {
    status: 200,
    body: { requestId: 'q2', index: 0, state: 'failed', message: 'The child rejected the steer.' },
  };
  await send('try the other branch');
  await expect(guidanceStatus).toHaveText('Guidance was not sent.');
  await expect(input).toHaveValue('try the other branch');

  reply = { status: 409, body: { code: 'run_not_active', error: 'This run is not active.' } };
  await send('try the other branch');
  await expect(guidanceStatus).toHaveText('Guidance was not sent.');
  await expect(input).toHaveValue('try the other branch');

  // Sent but not yet acknowledged: cleared and held, since resending would risk a duplicate.
  reply = {
    status: 200,
    body: { requestId: 'q3', index: 0, state: 'pending', message: 'No child acknowledgment arrived within 3 seconds.' },
  };
  await send('wrap up soon');
  await expect(input).toHaveValue('');
  await expect(guidanceStatus).toHaveText('Delivery is unconfirmed. Check the run before sending again.');
  await expect(steerRegion.getByText('wrap up soon')).toBeVisible();
  await expect(steerRegion.getByRole('button', { name: 'Copy to draft' })).toBeVisible();
  await expect(steerRegion.getByRole('button', { name: 'Dismiss' })).toBeVisible();

  // The regression this test exists for: guidance never becomes a parent prompt.
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toEqual([]);
});

test('the activity dock lists the runs and opens one in a temporary agent tab', async ({ page, cockpit }) => {
  const now = Date.now();
  const journal = writeRunJournal('s1', 'run-dock', [
    journalEntry('j1', { role: 'user', content: [{ type: 'text', text: 'Review the diff.' }] }),
    journalEntry('j2', {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading the hub adapter first.' },
        { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'src/adapters/server/headlessHub.ts' } },
      ],
    }),
  ]);
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-dock',
    agent: 'po-reviewer',
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: 'Review the diff.',
    cwd: '/workspace/po',
    currentTool: 'working: reading the hub adapter',
    toolCount: 4,
    sessionFile: journal,
  });
  // Without an assignment the dock falls back to the live tool.
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-unassigned',
    agent: 'po-reviewer',
    state: 'running',
    startedAt: now,
    lastUpdate: now,
    task: '',
    cwd: '/workspace/po',
    currentTool: 'working: reading the hub adapter',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  // The runtime's footer status is what makes the group exist; the plugin
  // section then replaces its one-line summary.
  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'st-agents',
    method: 'setStatus',
    statusKey: 'po-team-agents',
    statusText: 'Agents ◑',
  });

  await page.getByTestId('mobile-activity-open').click();
  const row = page.getByTestId('activity-run-run-dock');
  await expect(row).toBeVisible();
  await expect(row).toContainText('po-reviewer');
  await expect(row).toContainText('Review the diff.');
  await expect(row).toContainText('1m');
  await expect(page.getByTestId('activity-run-run-unassigned')).toContainText('working: reading the hub adapter');
  await expect(page.getByTestId('activity-summary-agents')).toBeHidden();

  // The row opens the run's own conversation as a tab of its own, rendered
  // on the same transcript as the session: gutters, markdown, tool cards.
  await row.click();
  await expect(page.getByTestId('activity-dock')).toBeHidden();
  await expect(page).toHaveURL(/\/session\/s1\/subagents-run-run-dock$/);
  const chip = page.getByTestId('tab-subagents-run-run-dock');
  await expect(chip).toHaveText('po-reviewer #dock');
  const dockRegion = page.getByRole('region', { name: 'po-reviewer' });
  await expect(dockRegion.getByRole('heading', { level: 2 })).toHaveAccessibleName('po-reviewer #dock');
  await expect(dockRegion.getByText('RUNNING', { exact: true })).toBeVisible();
  const thread = dockRegion.getByTestId('thread-timeline');
  await expect(thread.getByTestId('entry-user')).toContainText('Review the diff.');
  await expect(thread.getByTestId('entry-assistant')).toContainText('Reading the hub adapter first.');
  const tool = thread.getByTestId('entry-tool');
  await expect(tool).toHaveAttribute('data-tool-name', 'read');
  await expect(tool).toHaveAttribute('data-tool-state', 'running');
  await tool.getByTestId('tool-expand').click();
  // The journal grows while the tab is open; the result settles the card.
  appendRunJournal(journal, [
    journalEntry('j3', {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'export function createSessionHub' }],
      isError: false,
    }),
  ]);
  await expect(tool).toHaveAttribute('data-tool-state', 'ok');
  await expect(tool).toContainText('export function createSessionHub');

  // The same run again focuses the open tab rather than opening a second one.
  await page.getByTestId('mobile-activity-open').click();
  await page.getByTestId('activity-run-run-dock').click();
  await expect(page.getByTestId('activity-dock')).toBeHidden();
  await expect(page.getByTestId('tab-subagents-run-run-dock-chip')).toHaveCount(1);
  await page.getByTestId('tab-subagents-run-run-dock-close').click();
  await expect(page).toHaveURL(/\/session\/s1$/);
  await expect(chip).toHaveCount(0);
});

test('a dialog with an open select dismisses and reopens with working controls', async ({ page, cockpit }) => {
  writeAgentDefinition(cockpit.agentDir, 'nested-overlay-e2e', 'Exercises a nested overlay lifecycle.');

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  await page.getByTestId('subagents-launch').click();
  await page.getByTestId('catalog-filter').fill('nested-overlay-e2e');
  const agent = page.getByRole('button', { name: /nested-overlay-e2e Exercises/ });
  await agent.click();

  const launchDialog = page.getByTestId('launch-dialog');
  await expect(launchDialog).toBeVisible();
  const modelOverride = launchDialog.getByRole('combobox', { name: 'Model override' });
  await modelOverride.click();
  await expect(launchDialog.locator('[data-slot="select-trigger"][data-state="open"]')).toHaveCount(1);
  await expect(page.locator('[data-slot="select-content"]')).toHaveAttribute('data-state', 'open');
  await expect(page.locator('[data-slot="select-content"]')).toBeVisible();
  await expect(page.locator('[data-slot="select-content"] :focus')).toHaveCount(1);
  const box = await launchDialog.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + 12, box!.y + 12);
  await expect(page.locator('[data-slot="select-content"]')).toHaveCount(0);
  await expect(launchDialog).toBeVisible();
  await launchDialog.getByRole('combobox', { name: 'Model override' }).click();
  await expect(page.locator('[data-slot="select-content"]')).toBeVisible();
  await page.locator('[data-slot="dialog-overlay"]').click({ position: { x: 8, y: 8 } });
  await expect(page.locator('[data-slot="select-content"]')).toHaveCount(0);
  await expect(launchDialog).toBeHidden();

  await page.getByTestId('subagents-launch').click();
  await page.getByTestId('catalog-filter').fill('nested-overlay-e2e');
  await agent.click();
  await expect(launchDialog).toBeVisible();
  await page.getByTestId('launch-task').fill('Still interactive.');
  const context = launchDialog.getByRole('combobox', { name: 'Context' });
  await context.click();
  await page.getByRole('option', { name: 'This conversation' }).click();
  await expect(context).toHaveText('This conversation');
  await expect(page.getByTestId('launch-submit')).toBeEnabled();
});

test('the catalog lists the agents the session can launch and launches one through the session API', async ({
  page,
  cockpit,
}) => {
  writeAgentDefinition(cockpit.agentDir, 'reviewer-e2e', 'Reviews a diff for the e2e suite.');

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  await page.getByTestId('activity-open-agents').click();
  await page.getByTestId('subagents-launch').click();
  const drawer = page.getByLabel('Agent catalog', { exact: true });
  await expect(drawer).toBeVisible();
  const row = drawer.getByRole('button', { name: /reviewer-e2e Reviews/ });
  await expect(row).toContainText('Reviews a diff for the e2e suite');
  await page.getByTestId('catalog-filter').fill('reviewer-e2e');
  await expect(drawer.locator('button[aria-pressed]')).toHaveCount(1);
  await row.click();

  await expect(page.getByTestId('launch-dialog')).toBeVisible();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('launch-task').fill('Review the diff.');
  await page.getByRole('combobox', { name: 'Context' }).click();
  await page.getByRole('option', { name: 'Fresh context' }).click();
  await page.route('**/api/workspaces/*/sessions/s1/plugins/team/run', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ runId: 'run-launched' }) }),
  );
  const requestPromise = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/sessions/s1/plugins/team/run'),
  );
  await page.getByTestId('launch-submit').click();
  const request = await requestPromise;
  expect(request.postDataJSON()).toEqual({ agent: 'reviewer-e2e', task: 'Review the diff.', fork: false });
  await expect(page.getByTestId('launch-dialog')).toBeHidden();
  await expect(drawer).toBeHidden();

  // The run the launch produced opens its own tab as soon as the fleet reports it.
  const now = Date.now();
  writeRunStatus('s1', {
    version: 1,
    runId: 'run-launched',
    agent: 'reviewer-e2e',
    state: 'running',
    startedAt: now,
    lastUpdate: now,
    task: 'Review the diff.',
    cwd: '/workspace/po',
  });
  await expect(page).toHaveURL(/\/session\/s1\/subagents-run-run-launched$/);
  await expect(page.getByTestId('tab-subagents-run-run-launched')).toHaveText('reviewer-e2e #laun');
  await expect(
    page.getByRole('region', { name: 'reviewer-e2e' }).getByRole('heading', { level: 2 }),
  ).toHaveAccessibleName('reviewer-e2e #laun');
});
