import { expect, test } from '../support/cockpit';
import { appendRunnerLog, writeRunnerRecord } from '../support/runnerRuns';
import { registerVoice } from './manualVoice.helpers';

// The dock's groups are declared by po-team, po-runner, and
// po-workflow, so this suite serves the synced-style bundle the Playwright
// global setup built from those packages' manifests.
// These specs drive the Advanced template's dock, runners and queue; Elegant is the default.
test.use({ assets: 'synced', template: 'po-template-advanced' });

const status = (statusKey: string, statusText?: string) => ({
  type: 'extension_ui_request',
  id: `st-${statusKey}-${Math.random()}`,
  method: 'setStatus',
  statusKey,
  ...(statusText === undefined ? {} : { statusText }),
});

const widget = (widgetKey: string) => ({
  type: 'extension_ui_request',
  id: `wg-${widgetKey}`,
  method: 'setWidget',
  widgetKey,
  widgetLines: ['running'],
});

test('shows a retry state when composition delivery fails before the Activity dock is mounted', async ({
  page,
  cockpit,
}) => {
  let compositionAvailable = false;
  await page.route('**/api/compositions', async (route) => {
    if (compositionAvailable) {
      await route.continue();
      return;
    }
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary' }) });
  });
  // Verify the shell first, then fail composition discovery before the dock mounts.
  await page.route('**/api/compositions', (route) => route.continue(), { times: 1 });

  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('activity-error')).toBeVisible();
  await expect(page.getByTestId('activity-empty')).toBeHidden();

  compositionAvailable = true;
  // The synced fixture holds pointer-events: none on <html> until composition styles mount, so a force click is dropped by hit-testing.
  await page.getByTestId('activity-retry').dispatchEvent('click');
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('activity-error')).toBeHidden();
  await expect(page.getByTestId('activity-workflow-launch')).toBeVisible();
});

test('keeps last-known activity visible while the bridge reconnects', async ({ page, cockpit }) => {
  writeRunnerRecord(cockpit.runnerStore, 's1', { id: 'runner-web', name: 'web', command: 'pnpm dev' });
  let disconnected = false;
  const closeSockets: Array<() => Promise<void>> = [];
  await page.routeWebSocket(/.*/, async (socket) => {
    if (disconnected) {
      await socket.close();
      return;
    }
    socket.connectToServer();
    closeSockets.push(() => socket.close());
  });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit(status('po-runner-runners'));
  await expect(page.getByTestId('activity-runners')).toBeVisible();
  await expect(page.getByTestId('activity-offline')).toBeHidden();

  disconnected = true;
  await Promise.all(closeSockets.map((close) => close()));
  await expect(page.getByTestId('activity-offline')).toContainText('The cockpit lost its bridge.');
  await expect(page.getByTestId('activity-runners')).toBeVisible();

  disconnected = false;
  await expect(page.getByTestId('activity-offline')).toBeHidden();
});

test('keeps the workflow launcher available before any package reports work', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await expect(page.getByTestId('activity-dock')).toBeVisible();
  await expect(page.getByTestId('activity-workflows')).toBeVisible();
  await expect(page.getByTestId('activity-workflow-launch')).toBeVisible();
  await expect(page.getByTestId('activity-empty')).toBeHidden();
  await expect(page.getByTestId('activity-busy')).toBeHidden();
  await expect(page.getByTestId('background-work-notice')).toBeHidden();
});

// The prompt library is no longer a dock group; it is reached from the
// composer's '+' menu. The test stays in this suite because it needs the same
// synced bundle the dock groups do.
test('keeps the prompts dialog interactive after outside dismissal and reopening', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  const dialog = page.getByTestId('prompts-dialog');
  const openLibrary = async (): Promise<void> => {
    await page.getByTestId('composer-attach').click();
    await page.getByTestId('composer-menu-prompts').click();
  };

  await openLibrary();
  await expect(dialog).toBeVisible();
  await page.getByTestId('prompts-filter').fill('dismiss before reopening');
  await page.locator('[data-slot="dialog-overlay"]').click({ position: { x: 8, y: 8 } });
  await expect(dialog).toBeHidden();

  await openLibrary();
  await expect(dialog).toBeVisible();
  await page.getByTestId('prompts-filter').fill('interactive after reopening');
  await expect(page.getByTestId('prompts-filter')).toHaveValue('interactive after reopening');
  await page.getByTestId('prompts-new').click();
  await expect(page.getByTestId('prompts-name')).toBeVisible();
  await expect(page.getByTestId('prompts-text')).toBeVisible();
});

test('lists the groups whose packages report in, each rendered by its own plugin', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-team-agents'));
  cockpit.session.emit(status('po-runner-runners'));
  cockpit.session.emit(widget('workflow-mcp-progress'));

  await expect(page.getByTestId('activity-agents')).toBeVisible();
  await expect(page.getByTestId('activity-runners')).toBeVisible();
  await expect(page.getByTestId('activity-runners')).toHaveAttribute('data-active', 'false');
  await expect(page.getByTestId('activity-workflows')).toBeVisible();
  // Idle runner cards stay visible and inactive; other plugins still render their own empty states.
  await expect(page.getByTestId('activity-summary-agents')).toHaveText('Idle');
  await expect(page.getByTestId('activity-summary-workflows')).toHaveText('Idle');
  await expect(page.getByTestId('background-work-notice')).toBeHidden();
});

test('keeps bottom-pinned groups visible while ordinary groups scroll', async ({ page, cockpit }) => {
  await page.setViewportSize({ width: 1280, height: 280 });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-team-agents'));
  cockpit.session.emit(status('po-runner-runners'));
  cockpit.session.emit(widget('workflow-mcp-progress'));
  registerVoice(cockpit, { activation: 'active' });
  cockpit.session.emit(status('po-voice', 'listening'));

  const scroll = page.getByTestId('activity-scroll');
  const pinned = page.getByTestId('activity-pinned');
  await expect(page.getByTestId('activity-voice')).toBeVisible();
  await expect(pinned.getByTestId('activity-voice')).toBeVisible();
  await expect.poll(() => scroll.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

  const pinnedTop = await pinned.evaluate((element) => element.getBoundingClientRect().top);
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(page.getByTestId('activity-voice')).toBeVisible();
  expect(await pinned.evaluate((element) => element.getBoundingClientRect().top)).toBe(pinnedTop);
});

test('highlights background work and renders its resume notice once the agent settles', async ({ page, cockpit }) => {
  // The dock's busy state is the runner channel's, so the run has to exist.
  writeRunnerRecord(cockpit.runnerStore, 's1', { id: 'runner-web', name: 'web', command: 'pnpm dev' });
  cockpit.session.setBackgroundWorkActive(true);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  const activityButton = page.getByTestId('mobile-activity-open');
  const notice = page.getByTestId('background-work-notice');

  await expect(page.getByTestId('activity-runners')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('activity-busy')).toHaveText('1 running in the background');
  await expect(activityButton).toHaveAttribute('data-active', 'true');
  await expect(activityButton).toHaveClass(/text-po-yellow/);

  // While the agent is still working the transcript already shows the work.
  cockpit.session.emit({ type: 'agent_start' });
  await expect(notice).toBeHidden();

  // A state response sampled before the run must not override the lifecycle phase.
  cockpit.session.emit({
    type: 'response',
    command: 'get_state',
    success: true,
    data: { isStreaming: false },
  });
  await expect(notice).toBeHidden();

  cockpit.session.emit({ type: 'agent_settled' });
  await expect(notice).toHaveText('Background work is still running. The agent will resume when results are ready.');
  const railStatus = page.getByTestId('session-card-s1').getByTestId('session-status');
  await expect(railStatus).toHaveText('running');
  await expect.poll(() => notice.evaluate((element) => getComputedStyle(element).position)).toBe('static');
  await expect.poll(() => notice.evaluate((element) => element.parentElement?.lastElementChild === element)).toBe(true);

  writeRunnerRecord(cockpit.runnerStore, 's1', {
    id: 'runner-web',
    name: 'web',
    command: 'pnpm dev',
    record: {
      state: 'completed',
      exit: { reason: 'completed', code: 0, signal: null, finishedAt: new Date().toISOString() },
    },
  });
  // Runner updates are lifecycle snapshots, not filesystem notifications.
  cockpit.publishSessionEvent('runner_runs', 's1', { runs: [] });
  await expect(page.getByTestId('activity-busy')).toBeHidden();
  cockpit.session.setBackgroundWorkActive(false);
  await expect(railStatus).toHaveText('done');

  cockpit.session.emit({ type: 'agent_start' });
  await expect(notice).toBeHidden();
});

test('shows an active goal without claiming background work is running', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-goal-current', 'active 0s · ship the regression fix'));
  cockpit.session.emit({ type: 'agent_settled' });

  await expect(page.getByTestId('activity-goal')).toBeVisible();
  await expect(page.getByTestId('activity-goal')).toHaveAttribute('data-active', 'false');
  await expect(page.getByTestId('activity-busy')).toBeHidden();
  await expect(page.getByTestId('mobile-activity-open')).toHaveAttribute('data-active', 'false');
  await expect(page.getByTestId('background-work-notice')).toBeHidden();
});

test('the group name opens its owning plugin panel', async ({ page, cockpit }) => {
  writeRunnerRecord(cockpit.runnerStore, 's1', { id: 'runner-web', name: 'web', command: 'pnpm dev' });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit(status('po-team-agents'));
  cockpit.session.emit(status('po-runner-runners'));
  await expect(page.getByTestId('activity-keys-runners')).toHaveText('r l');

  await page.getByTestId('activity-open-runners').click();
  await expect(page).toHaveURL(/\/session\/s1\/runner-runs$/);

  await page.getByTestId('activity-open-agents').click();
  await expect(page).toHaveURL(/\/session\/s1\/subagents-fleet$/);
});

test('the runners group lists only what is up now, and a row opens its log', async ({ page, cockpit }) => {
  writeRunnerRecord(cockpit.runnerStore, 's1', {
    id: 'runner-api',
    name: 'api',
    command: 'pnpm dev --filter api',
    logText: 'listening on 7533\nGET /health 200\nGET /missing 404\n',
  });
  // A finished run leaves the dock the moment it exits, failure included: the
  // group answers "what is happening", not "what happened".
  writeRunnerRecord(cockpit.runnerStore, 's1', {
    id: 'runner-old',
    name: 'lint',
    command: 'pnpm lint',
    record: {
      state: 'completed',
      exit: { reason: 'completed', code: 1, signal: null, finishedAt: new Date().toISOString() },
    },
  });
  // A runner that has not written anything yet still has to say what it is.
  writeRunnerRecord(cockpit.runnerStore, 's1', { id: 'runner-quiet', name: 'quiet', command: 'pnpm build' });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit(status('po-runner-runners', 'Runners 1 ●'));

  const row = page.getByTestId('activity-runner-runner-api');
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-runner-tone', 'running');
  await expect(row).toContainText('api');
  // A running row shows what the runner is doing, not what it was asked to do:
  // the command never changes, and the last log line is the progress.
  const detail = page.getByTestId('activity-runner-detail-runner-api');
  await expect(detail).toHaveAttribute('data-detail', 'tail');
  await expect(detail).toHaveText('GET /missing 404');

  // The line follows the log, so a row left open keeps up with the run.
  appendRunnerLog(cockpit.runnerStore, 's1', 'runner-api', 'GET /health 200\nPOST /orders 201\n');
  await expect(detail).toHaveText('POST /orders 201');

  // Until the first line lands, the command is what the row has to say.
  const quiet = page.getByTestId('activity-runner-detail-runner-quiet');
  await expect(quiet).toHaveAttribute('data-detail', 'command');
  await expect(quiet).toHaveText('pnpm build');
  await expect(page.getByTestId('activity-runner-runner-old')).toHaveCount(0);
  await expect(page.getByTestId('activity-summary-runners')).toBeHidden();

  const stop = page.getByTestId('activity-runner-stop-runner-api');
  await stop.click();
  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('/runners stop runner-api');
  await expect(stop).toHaveAttribute('data-stopping', 'true');
});

test('a runner row opens its log in a tab, which reads the file over the plugin API', async ({ page, cockpit }) => {
  writeRunnerRecord(cockpit.runnerStore, 's1', {
    id: 'runner-api',
    name: 'api',
    command: 'pnpm dev --filter api',
    logText: 'listening on 7533\nGET /health 200\nGET /missing 404\n',
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit(status('po-runner-runners', 'Runners 1 ●'));

  await page.getByTestId('activity-runner-runner-api').click();

  const panel = page.getByTestId('runner-log-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('runner-log-name')).toHaveText('api');
  await expect(page.getByTestId('runner-log-state')).toHaveText('running');
  // The lines come from the file on disk, through the hub's plugin API mount.
  await expect(page.getByTestId('runner-log-body')).toContainText('listening on 7533');
  await expect(page.getByTestId('runner-log-body')).toContainText('GET /missing 404');
  await expect(page.getByTestId('runner-log-download')).toBeVisible();

  // The composer addresses the session's agent, so a panel that is a view of
  // something else must not carry one: a prompt box under the log would send
  // somewhere the reader is not looking.
  await expect(page.getByTestId('composer-input')).toHaveCount(0);
  await expect(page.getByTestId('axis-model')).toHaveCount(0);

  await page.getByTestId('tab-conversation').click();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByTestId('axis-model')).toBeVisible();
});

test('the log search filters to matching lines and pauses following', async ({ page, cockpit }) => {
  writeRunnerRecord(cockpit.runnerStore, 's1', {
    id: 'runner-api',
    name: 'api',
    command: 'pnpm dev --filter api',
    // Long enough that the two lines of context around a match cannot reach
    // the far end, so a filtered view is visibly different from the tail.
    logText: `listening on 7533\nGET /missing 404\n${Array.from({ length: 12 }, (_, index) => `GET /health 200 #${String(index)}`).join('\n')}\nshutting down\n`,
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit(status('po-runner-runners', 'Runners 1 ●'));
  await page.getByTestId('activity-runner-runner-api').click();
  await expect(page.getByTestId('runner-log-body')).toContainText('shutting down');

  await page.getByTestId('runner-log-search').fill('missing');
  await expect(page.getByTestId('runner-log-body')).toContainText('GET /missing 404');
  await expect(page.getByTestId('runner-log-body')).not.toContainText('shutting down');
  await expect(page.getByTestId('runner-log-stats')).toContainText('of 15 lines');
  // A filtered view is a snapshot, so following is off while a query is set.
  await expect(page.getByTestId('runner-log-follow')).toBeDisabled();
  await expect(page.getByTestId('runner-log-follow')).toContainText('Paused while searching');
});

test('the workflows group lists the session runs and points the workflow dock at one', async ({ page, cockpit }) => {
  const at = new Date().toISOString();
  const { runId } = await cockpit.seedWorkflowRun({
    workspace: 'default',
    stage: 'running',
    runKey: 'release-hardening',
    record: { env: { PO_SESSION_ID: 's1' }, displayName: 'Release Hardening' },
    progress: [
      { type: 'job', status: 'running', job: 'build', index: 0, total: 2, at },
      { type: 'step', status: 'running', job: 'build', step: 'edit src/routes/token.ts', at },
    ],
  });

  cockpit.session.setBackgroundWorkActive(true);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit(widget('workflow-mcp-progress'));
  cockpit.publishSessionEvent('workflow_runs', 's1', {
    runs: [
      {
        runId,
        workspace: 'default',
        stage: 'running',
        runKey: 'release-hardening',
        ownerSessionId: 's1',
        displayName: 'Release Hardening',
        workflowName: 'Release Hardening',
        workflowPath: '/workspace/automations/release-hardening.workflow.yml',
        startedAt: at,
        position: { job: 'build', step: 'edit src/routes/token.ts' },
        jobs: [
          {
            name: 'build',
            phase: 'job',
            status: 'running',
            steps: [{ name: 'edit src/routes/token.ts', status: 'running' }],
          },
        ],
      },
    ],
  });
  // The workflow face appears for a session that owns a run, but the rail stays on Activity.
  await expect(page.getByTestId('dock-tab-workflow')).toHaveAttribute('data-active', 'false');
  await expect(page.getByTestId('dock-tab-activity')).toHaveAttribute('data-active', 'true');

  const row = page.getByTestId('activity-workflow-release-hardening');
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-run-tone', 'running');
  await expect(row).toContainText('Release Hardening');
  await expect(row).toContainText('build · edit src/routes/token.ts');
  await expect(page.getByTestId('activity-summary-workflows')).toBeHidden();
  await expect(page.getByTestId('activity-workflows')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('background-work-notice')).toBeVisible();

  await row.click();
  await expect(page).toHaveURL(/\/session\/s1\/workflows-run-default(?:%2F|%252F)release-hardening$/);
  await expect(page.getByTestId('workflow-dock-run')).toContainText('Release Hardening');
  await page.getByTestId('dock-tab-workflow').click();
  await expect(page.getByTestId('activity-dock').getByTestId('workflow-dock-run')).toContainText('Release Hardening');
});

test('the dock can be hidden and brought back', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('activity-close').click();
  await expect(page.getByTestId('activity-dock')).toBeHidden();

  await page.getByTestId('activity-show').click();
  await expect(page.getByTestId('activity-dock')).toBeVisible();
});
