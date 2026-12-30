import fs from 'node:fs';

import { expect, test } from '../support/cockpit';
import { workflowArtifactDir, writeWorkflowArtifact } from '../support/workflowRuns';

// The workflow dock face is not in the package's own bundle: it arrives through
// the po sync path, so this suite serves the synced-style bundle the
// Playwright global setup built from po-workflow's manifest.
// These specs drive the Advanced template's dock, runners and queue; Elegant is the default.
test.use({ assets: 'synced', template: 'po-template-advanced' });

// Runs are tied to the fixture's first session ('s1') the way po-workflow
// ties them: the PO_SESSION_ID the launcher stamped into the record's env.
const OWNED = { env: { PO_SESSION_ID: 's1' } };

test.describe('durable running workflow', () => {
  test.use({
    seedWorkflows: {
      run: async ({ workflowHome, seedWorkflowRun }) => {
        const at = new Date().toISOString();
        const workflowPath = `${workflowHome}/release.workflow.yaml`;
        fs.mkdirSync(workflowHome, { recursive: true });
        fs.writeFileSync(
          workflowPath,
          JSON.stringify({
            name: 'Release Hardening',
            jobs: {
              research: { steps: [{ name: 'map the risk surface', run: 'true' }] },
              build: {
                needs: ['research'],
                steps: [
                  { name: 'resolve inputs', run: 'true' },
                  { name: 'edit src/routes/token.ts', run: 'true' },
                  { name: 'verify build', run: 'true' },
                ],
              },
              publish: { needs: ['build'], steps: [{ name: 'ship release', run: 'true' }] },
            },
          }),
        );
        await seedWorkflowRun({
          workspace: 'default',
          stage: 'running',
          runKey: 'release-hardening',
          workflowDescription: 'Hardens and verifies a release before publishing.',
          record: { ...OWNED, workflowPath, displayName: 'Release Hardening', workflowName: 'Release Hardening' },
          progress: [
            { type: 'job', status: 'running', job: 'research', index: 0, total: 3, at },
            { type: 'step', status: 'running', job: 'research', step: 'map the risk surface', at },
            { type: 'step', status: 'completed', job: 'research', step: 'map the risk surface', at },
            { type: 'job', status: 'completed', job: 'research', at },
            { type: 'job', status: 'running', job: 'build', index: 1, total: 3, at },
            { type: 'step', status: 'completed', job: 'build', step: 'resolve inputs', at },
            { type: 'step', status: 'running', job: 'build', step: 'edit src/routes/token.ts', at },
          ],
        });
      },
    },
  });

  test('shows a running workflow with its jobs, steps, and breadcrumb', async ({ page, cockpit }) => {
    expect((await cockpit.listSeededWorkflowRuns('default')).map((run) => run.runKey)).toContain('release-hardening');

    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('workflow-dock-run')).toContainText('Release Hardening');
    await expect(page.getByTestId('workflow-dock-state')).toHaveAttribute('data-run-state', 'running');
    await expect(page.getByTestId('workflow-dock-run')).toContainText('build › edit src/routes/token.ts');
    await expect(page.getByTestId('delete-workflow')).toHaveCount(0);

    // The active step leads, and the moving job is open with its steps' states.
    await expect(page.getByTestId('workflow-dock-active-edit src/routes/token.ts')).toBeVisible();
    await expect(page.getByTestId('job-row-research')).toHaveAttribute('data-job-status', 'completed');
    await expect(page.getByTestId('job-row-build')).toHaveAttribute('data-job-status', 'running');
    await expect(page.getByTestId('job-row-build')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('step-row-resolve inputs')).toHaveAttribute('data-step-status', 'completed');
    await expect(page.getByTestId('step-row-edit src/routes/token.ts')).toHaveAttribute('data-step-status', 'running');
    await expect(page.getByTestId('job-row-publish')).toHaveAttribute('data-job-status', 'pending');
    await expect(page.getByTestId('step-row-verify build')).toBeDisabled();
    await expect(page.getByTestId('step-row-ship release')).toBeVisible();
    await expect(page.getByTestId('step-row-ship release')).toBeDisabled();
    await expect(page.getByTestId('step-row-map the risk surface')).toHaveAttribute('data-step-status', 'completed');
    // Every job starts expanded, but can still be folded and reopened.
    await page.getByTestId('job-row-research').click();
    await expect(page.getByTestId('step-row-map the risk surface')).toHaveCount(0);
    await page.getByTestId('job-row-research').click();
    await expect(page.getByTestId('step-row-map the risk surface')).toBeVisible();
    await expect(page.getByTestId('workflow-dock-artifacts')).toHaveCount(0);

    // The active step opens its own view.
    await page.getByTestId('workflow-dock-active-edit src/routes/token.ts').click();
    await expect(page).toHaveURL(/\/session\/s1\/workflows-step-/);
    await expect(page.getByTestId('step-terminal-panel')).toBeVisible();
  });
});

test.describe('step session focus', () => {
  test.use({ sessionCount: 3 });

  test('an external recovered running step clears its old conversation and guidance on indexed restart', async ({
    page,
    cockpit,
  }) => {
    const at = new Date().toISOString();
    const fixture = { workspace: 'default', stage: 'running' as const, runKey: 'recovered-run' };
    const ref = { kind: 'session', id: 's2' };
    const progress = [
      { type: 'job', status: 'running', job: 'build', index: 0, total: 1, at },
      { type: 'step', status: 'running', job: 'build', step: 'implement', index: 0, at },
      { type: 'step', status: 'running', job: 'build', step: 'implement', ref, at },
    ];
    await cockpit.seedWorkflowRun({ ...fixture, record: OWNED, progress });
    const runningRun = {
      ...fixture,
      displayName: 'Recovered Run',
      workflowName: fixture.runKey,
      workflowPath: `/workspace/automations/${fixture.runKey}.workflow.yml`,
      startedAt: at,
      jobs: [
        { name: 'build', phase: 'job', status: 'running', steps: [{ name: 'implement', status: 'running', ref }] },
      ],
    };

    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    cockpit.publishSessionEvent('workflow_runs', 's1', { runs: [runningRun] });
    await page.getByTestId('dock-tab-workflow').click();
    await page.getByTestId('workflow-dock-active-implement').click();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await cockpit.sessions[1].waitForAttach();
    await page.getByTestId('composer-input').fill('old conversation draft');

    // The interrupted attempt never settled. An indexed start still replaces it.
    const restartedAt = new Date(Date.parse(at) + 1000).toISOString();
    await cockpit.seedWorkflowRun({
      ...fixture,
      record: OWNED,
      progress: [
        ...progress,
        { type: 'step', status: 'running', job: 'build', step: 'implement', index: 0, at: restartedAt },
      ],
    });
    // Live channels carry the folded view, not raw progress events. The parser's
    // indexed-restart contract is covered by workflow unit tests.
    await page.getByRole('button', { name: /session-1/ }).click();
    await expect(page).toHaveURL(/\/session\/s1$/);
    cockpit.publishSessionEvent('workflow_runs', 's1', {
      runs: [
        {
          ...runningRun,
          jobs: [
            {
              name: 'build',
              phase: 'job',
              status: 'running',
              steps: [{ name: 'implement', status: 'running', startedAt: restartedAt }],
            },
          ],
        },
      ],
    });
    await page.getByTestId('dock-tab-workflow').click();
    await page.getByTestId('step-row-implement').click();
    await expect(page.getByTestId('step-terminal-panel')).toBeVisible();
    await expect(page.getByTestId('step-conversation-panel')).toHaveCount(0);
    await expect(page.getByTestId('composer-input')).toHaveCount(0);
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('step-row-implement')).toHaveAttribute('data-step-status', 'running');
  });

  test('a terminal workflow with a stale running step retains conversation without offering guidance', async ({
    page,
    cockpit,
  }) => {
    const at = new Date().toISOString();
    const fixture = { workspace: 'default', stage: 'error' as const, runKey: 'interrupted-run' };
    const ref = { kind: 'session', id: 's2' };
    await cockpit.seedWorkflowRun({
      ...fixture,
      record: { ...OWNED, outcome: 'failed', finishedAt: at },
      progress: [
        { type: 'job', status: 'running', job: 'build', index: 0, total: 1, at },
        { type: 'step', status: 'running', job: 'build', step: 'implement', ref, at },
      ],
    });

    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    cockpit.publishSessionEvent('workflow_runs', 's1', {
      runs: [
        {
          ...fixture,
          displayName: 'Interrupted Run',
          workflowName: fixture.runKey,
          workflowPath: `/workspace/automations/${fixture.runKey}.workflow.yml`,
          startedAt: at,
          finishedAt: at,
          outcome: 'failed',
          jobs: [
            { name: 'build', phase: 'job', status: 'running', steps: [{ name: 'implement', status: 'running', ref }] },
          ],
        },
      ],
    });
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('workflow-dock-attention')).toBeVisible();
    await expect(page.getByTestId('step-row-implement')).toHaveAttribute('data-step-status', 'running');
    await page.getByTestId('step-row-implement').click();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await cockpit.sessions[1].waitForAttach();
    await expect(page.getByTestId('step-terminal-panel')).toHaveCount(0);
    await expect(page.getByTestId('step-steer-composer')).toHaveCount(0);
  });

  test('parent and step tabs keep separate drafts and send Abort to the focused step', async ({ page, cockpit }) => {
    const at = new Date().toISOString();
    await cockpit.seedWorkflowRun({
      workspace: 'default',
      stage: 'running',
      runKey: 'focused-run',
      record: OWNED,
      progress: [
        { type: 'job', status: 'running', job: 'build', at },
        { type: 'step', status: 'running', job: 'build', step: 'A', ref: { kind: 'session', id: 's2' }, at },
        { type: 'step', status: 'running', job: 'build', step: 'B', ref: { kind: 'session', id: 's3' }, at },
      ],
    });
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('composer-input').fill('parent draft');
    cockpit.publishSessionEvent('workflow_runs', 's1', {
      runs: [
        {
          workspace: 'default',
          stage: 'running',
          runKey: 'focused-run',
          displayName: 'Focused run',
          workflowPath: '/workspace/focused.yml',
          startedAt: at,
          jobs: [
            {
              name: 'build',
              phase: 'job',
              status: 'running',
              steps: [
                { name: 'A', status: 'running', ref: { kind: 'session', id: 's2' } },
                { name: 'B', status: 'running', ref: { kind: 'session', id: 's3' } },
              ],
            },
          ],
        },
      ],
    });
    await page.getByTestId('dock-tab-workflow').click();
    await page.getByTestId('step-row-A').click();
    await cockpit.sessions[1].waitForAttach();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await page.getByTestId('composer-input').fill('step A draft');
    cockpit.sessions[1].emit({ type: 'agent_start' });
    const aborted = cockpit.sessions[1].waitForCommand('abort');
    await page.getByTestId('composer-abort').click();
    await aborted;
    expect(cockpit.session.received.filter((frame) => frame.type === 'abort')).toEqual([]);
    await page.getByRole('button', { name: /session-1/ }).click();
    await expect(page).toHaveURL(/\/session\/s1$/);
    await expect(page.getByTestId('composer-input')).toHaveValue('parent draft');
    await page.getByTestId('dock-tab-workflow').click();
    await page.getByTestId('step-row-B').click();
    await cockpit.sessions[2].waitForAttach();
    await expect(page).toHaveURL(/\/session\/s3$/);
    await page.getByTestId('composer-input').fill('step B draft');
    await page.getByRole('button', { name: /session-2/ }).click();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await expect(page.getByTestId('composer-input')).toHaveValue('step A draft');
    await page.getByRole('button', { name: /session-1/ }).click();
    await expect(page.getByTestId('composer-input')).toHaveValue('parent draft');
    await expect(page).toHaveURL(/\/session\/s1$/);
    await page.screenshot({ path: test.info().outputPath('workflow-parent-focus.png') });
  });
});

test.describe('durable settled workflow deletion', () => {
  const failed = { workspace: 'default', stage: 'error' as const, runKey: 'failed-run' };
  test.use({
    seedWorkflows: {
      run: async ({ workflowHome, seedWorkflowRun }) => {
        await seedWorkflowRun({
          ...failed,
          record: { ...OWNED, displayName: 'Failed Run', outcome: 'failed', finishedAt: new Date().toISOString() },
        });
        writeWorkflowArtifact(workflowHome, failed, 'result.md', 'partial output');
      },
    },
  });

  test('cancels then deletes a failed run from the workflow list', async ({ page, cockpit }) => {
    const directory = workflowArtifactDir(cockpit.workflowHome, failed);
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('activity-workflows').getByText('Workflows', { exact: true }).click();
    await page.getByTestId('workflow-menu-failed-run').click();
    await page.getByTestId('workflow-delete-failed-run').click();
    await page.getByTestId('delete-workflow-cancel').click();
    expect(fs.existsSync(directory)).toBe(true);
    await page.getByTestId('workflow-menu-failed-run').click();
    await page.getByTestId('workflow-delete-failed-run').click();
    await page.getByTestId('delete-workflow-confirm').click();
    await expect(page.getByTestId('delete-workflow-dialog')).toHaveCount(0);
    await expect(page.getByTestId('workflow-menu-failed-run')).toHaveCount(0);
    expect(fs.existsSync(directory)).toBe(false);
  });
});

test.describe('durable settled workflow deletion from dock', () => {
  const fixture = { workspace: 'default', stage: 'completed' as const, runKey: 'finished-run' };
  test.use({
    seedWorkflows: {
      run: async ({ workflowHome, seedWorkflowRun }) => {
        await seedWorkflowRun({
          ...fixture,
          record: { ...OWNED, displayName: 'Finished Run', outcome: 'success', finishedAt: new Date().toISOString() },
        });
        writeWorkflowArtifact(workflowHome, fixture, 'result.md', 'valuable output');
      },
    },
  });

  test('confirms before permanently deleting a settled workflow', async ({ page, cockpit }) => {
    const runDir = workflowArtifactDir(cockpit.workflowHome, fixture);

    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('workflow-dock-run')).toContainText('Finished Run');
    await page.getByTestId('delete-workflow').click();
    await expect(page.getByTestId('delete-workflow-dialog')).toContainText('Delete Finished Run?');
    await expect(page.getByTestId('delete-workflow-dialog')).toContainText('logs and artifacts');
    await page.getByTestId('delete-workflow-cancel').click();
    await expect(page.getByTestId('delete-workflow-dialog')).toHaveCount(0);
    expect(fs.existsSync(runDir)).toBe(true);

    await page.getByTestId('delete-workflow').click();
    await page.getByTestId('delete-workflow-confirm').click();
    // With no run left the session has nothing for the face to show, so the dock falls back.
    await expect(page.getByTestId('dock-tab-workflow')).toHaveCount(0);
    expect(fs.existsSync(runDir)).toBe(false);
  });
});

test('the dock face appears with the first run and shows a failure live', async ({ page, cockpit }) => {
  const at = new Date().toISOString();
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('dock-tab-workflow')).toHaveCount(0);

  await cockpit.seedWorkflowRun({
    workspace: 'default',
    stage: 'running',
    runKey: 'dev-fix',
    record: { ...OWNED, displayName: 'Development Fix', workflowName: 'Development Fix' },
    progress: [
      { type: 'job', status: 'running', job: 'fix', index: 0, total: 1, at },
      { type: 'step', status: 'running', job: 'fix', step: 'implement the fix', at },
    ],
  });
  const runningRun = {
    runKey: 'dev-fix',
    workspace: 'default',
    displayName: 'Development Fix',
    workflowName: 'Development Fix',
    workflowPath: '/workspace/automations/dev-fix.workflow.yml',
    stage: 'running',
    startedAt: at,
    jobs: [],
  };
  cockpit.publishSessionEvent('workflow_runs', 's1', { runs: [runningRun] });
  // The Workflow dock tab appears once the session owns a run (without hijacking the active tab).
  await expect(page.getByTestId('dock-tab-workflow')).toBeVisible({ timeout: 5000 });
  await page.getByTestId('dock-tab-workflow').click();
  await expect(page.getByTestId('workflow-dock-run')).toContainText('Development Fix', { timeout: 5000 });

  const finishedAt = new Date().toISOString();
  await cockpit.moveWorkflowRun({ workspace: 'default', runKey: 'dev-fix' }, 'running', 'error', {
    outcome: 'failed',
    errorMessage: 'nx test failed: 3 of 41 checks',
    failedJob: 'fix',
    finishedAt,
  });
  cockpit.publishSessionEvent('workflow_runs', 's1', {
    runs: [
      {
        ...runningRun,
        stage: 'error',
        outcome: 'failed',
        errorMessage: 'nx test failed: 3 of 41 checks',
        failedJob: 'fix',
        finishedAt,
      },
    ],
  });

  await expect(page.getByTestId('workflow-dock-attention')).toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId('workflow-dock-attention')).toContainText("job 'fix' failed");
  await expect(page.getByTestId('workflow-dock-attention')).toContainText('Po couldn’t finish this workflow run.');
  await expect(page.getByTestId('workflow-dock-state')).toHaveAttribute('data-run-state', 'failed');
});

test.describe('durable foreign workflow isolation', () => {
  test.use({
    seedWorkflows: {
      run: async ({ seedWorkflowRun }) => {
        await seedWorkflowRun({
          workspace: 'default',
          stage: 'running',
          runKey: 'foreign',
          record: { env: { PO_SESSION_ID: 'someone-else' }, workflowPath: '/elsewhere/wf.workflow.yml' },
        });
        await seedWorkflowRun({
          workspace: 'default',
          stage: 'running',
          runKey: 'mine',
          record: OWNED,
        });
      },
    },
  });

  test('a workflow owned by another session stays off this dock', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('workflow-dock-run')).toContainText('mine', { timeout: 5000 });
    // One owned run: no picker, and the foreign run is nowhere.
    await expect(page.getByTestId('workflow-picker')).toHaveCount(0);
    await expect(page.getByText('foreign')).toHaveCount(0);
  });
});

test.describe('durable workflow picker search', () => {
  test.use({
    seedWorkflows: {
      run: async ({ seedWorkflowRun }) => {
        const finishedAt = new Date().toISOString();
        for (let index = 0; index < 30; index += 1) {
          const running = index >= 20;
          await seedWorkflowRun({
            workspace: 'default',
            stage: running ? 'running' : 'completed',
            runKey: `workflow-${String(index)}`,
            record: {
              ...OWNED,
              displayName: `Workflow ${String(index)}`,
              ...(running ? {} : { outcome: 'success', finishedAt }),
            },
          });
        }
      },
    },
  });

  test('searches thirty runs without turning them into a chip strip', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('dock-tab-workflow').click();
    await expect(page.getByTestId('workflow-picker')).toContainText('30 workflows', { timeout: 5000 });

    await page.getByTestId('workflow-picker').click();
    await page.getByTestId('workflow-picker-search').fill('Workflow 29');
    await expect(page.getByTestId('workflow-option-workflow-29')).toBeVisible();
    await expect(page.getByTestId('workflow-option-workflow-0')).toHaveCount(0);
    await page.getByTestId('workflow-option-workflow-29').click();
    await expect(page.getByTestId('workflow-picker')).toContainText('Workflow 29');
  });
});

test.describe('with a workflow session beside its launcher', () => {
  test.use({ sessionCount: 2 });

  test('a run handed to a workflow session opens that session from the launcher’s Activity row', async ({
    page,
    cockpit,
  }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    // The launcher's payload as the hub channel builds it: a run owned by its workflow session.
    // Routing an owner's update to its launcher is covered by the po-workflow channel tests.
    cockpit.publishSessionEvent('workflow_runs', 's1', {
      runs: [
        {
          runKey: 'handed',
          workspace: 'default',
          displayName: 'Handed Run',
          workflowPath: '/workspace/automations/handed.workflow.yml',
          stage: 'running',
          startedAt: new Date().toISOString(),
          ownerSessionId: 's2',
          launcherSessionId: 's1',
          jobs: [],
        },
      ],
    });
    // The launcher lists the run but does not own it, so it shows no workflow face of its own.
    await expect(page.getByTestId('activity-workflow-handed')).toHaveAttribute('data-delegated', 'true', {
      timeout: 5000,
    });
    await expect(page.getByTestId('dock-tab-workflow')).toHaveCount(0);
    await page.getByTestId('activity-workflow-handed').click();
    await expect(page).toHaveURL(/\/session\/s2$/);
  });
});

test('launches with local defaults and distinguishes inherited choices from errors', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('composer-input').click();
  await page.keyboard.press('Control+k');
  await page.keyboard.press('w');
  await expect(page.getByTestId('palette')).toHaveAttribute('data-path', 'w');
  await page.keyboard.press('l');
  await expect(page.getByTestId('workflow-launcher-dialog')).toBeVisible();
  // Wait for the initial catalog response before publishing the fixture's replacement.
  await expect(page.getByRole('heading', { name: 'No workflows found' })).toBeVisible();
  const workflow = {
    path: '/workspace/local.workflow.yaml',
    relativePath: 'local.workflow.yaml',
    name: 'local',
    description: 'Local defaults',
    tags: [],
    triggers: ['workflow_dispatch'],
    inputs: [{ name: 'size', required: true, default: '0' }],
    jobs: [],
    artifacts: [],
    runners: [],
    commands: [],
    choices: ['fast'],
    warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited' }],
  };
  cockpit.publishSessionEvent('workflow_catalog', 's1', {
    cwd: '/workspace',
    workflows: [
      {
        ...workflow,
        name: 'broken',
        relativePath: 'broken.workflow.yaml',
        path: '/workspace/broken.workflow.yaml',
        error: 'Missing local command',
      },
      workflow,
    ],
  });
  await page.getByTestId('workflow-choice-broken').click();
  const info = page.getByRole('region', { name: 'Workflow information' });
  await expect(info.getByRole('alert')).toHaveText('Missing local command');
  await expect(page.getByTestId('launch-configure')).toBeDisabled();
  await page.getByTestId('workflow-choice-local').click();
  await page.getByTestId('launch-configure').click();
  await expect(page.getByText('Model choice unavailable. Steps will use inherited settings.')).toBeVisible();
  await page.getByText('Advanced options', { exact: true }).click();
  await expect(page.getByTestId('launch-choice')).toHaveText('Workflow default');
  await expect(page.getByTestId('launch-runner')).toHaveCount(0);
  await expect(page.getByTestId('launch-command')).toHaveCount(0);
  await page.getByText('Launch details', { exact: true }).click();
  const line = '/workflow-launch local.workflow.yaml size=0';
  await expect(page.getByTestId('launch-command-preview')).toHaveText(line);
  const sent = cockpit.session.waitForCommand('prompt');
  await page.getByTestId('launch-submit').click();
  expect(await sent).toMatchObject({ message: line });
});

test.describe('workflow artifacts', () => {
  const live = { workspace: 'default', stage: 'running' as const, runKey: 'blog-post-live' };
  const broken = { workspace: 'default', stage: 'error' as const, runKey: 'blog-post-broken' };
  test.use({
    seedWorkflows: {
      run: async ({ workflowHome, seedWorkflowRun }) => {
        const started = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
        await seedWorkflowRun({
          ...live,
          record: { ...OWNED, workflowName: 'Blog post', startedAt: started(5) },
          progress: [{ type: 'job', status: 'running', job: 'write', index: 0, total: 1, at: started(4) }],
        });
        await seedWorkflowRun({
          ...broken,
          record: {
            ...OWNED,
            workflowName: 'Blog post',
            startedAt: started(60),
            outcome: 'failed',
            failedJob: 'research',
            finishedAt: started(50),
          },
        });
        writeWorkflowArtifact(workflowHome, live, 'SEO_REPORT.md', '# Search findings\nReadable output.');
        writeWorkflowArtifact(workflowHome, live, 'PUBLISH_PACKS.md', '');
        writeWorkflowArtifact(workflowHome, live, 'engine.log', 'live log');
        writeWorkflowArtifact(workflowHome, live, '.workflow/versions/SEO_REPORT.md/1-abc', 'sealed');
        writeWorkflowArtifact(workflowHome, broken, 'engine.log', 'research step exited 1');
      },
    },
  });

  test('opens a result nobody declared and the log of a failed run', async ({ page, cockpit }, testInfo) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await page.getByTestId('dock-tab-artifacts').click();
    await page.getByRole('button', { name: /switch artifact source/ }).click();
    await page.getByRole('menuitemradio', { name: /^Workflows/ }).click();

    // The live run is open; its blank placeholder and sealed versions are not files a person can read.
    const liveRun = page.getByTestId('workflow-artifacts-default/blog-post-live');
    await expect(liveRun).toContainText('Running');
    await expect(liveRun).toContainText('2 files');
    await expect(liveRun).not.toContainText('Publish packs');
    const trigger = liveRun.getByRole('button', { name: /Blog post/ });
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await expect(trigger.locator('svg')).toHaveCSS('rotate', '180deg');
    await testInfo.attach('workflow-artifacts', { body: await page.screenshot(), contentType: 'image/png' });
    await liveRun.getByRole('button', { name: /SEO report/ }).click();
    await expect(page.getByRole('heading', { name: 'Search findings' })).toBeVisible();

    const failedRun = page.getByTestId('workflow-artifacts-default/blog-post-broken');
    await failedRun.getByRole('button', { name: /Failed at Research/ }).click();
    await failedRun.getByRole('button', { name: /Run log/ }).click();
    await expect(page.getByText('research step exited 1')).toBeVisible();
  });
});
