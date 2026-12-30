import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '../support/cockpit';
import { publishRunStatuses, removeRunsScope, setTeamRunsTempRoot, writeRunStatus } from '../support/subagentRuns';

const RUNNING_IDENTITY = 'wren-worker-1';
const RUNNING_RUN_ID = 'run-task-2';
const PENDING_TASK = {
  id: 1,
  subject: 'Pending task',
  description: 'waiting to start',
  status: 'pending',
  blockedBy: [],
};
const RUNNING_TASK = {
  id: 2,
  subject: 'Running task',
  description: 'original detail',
  activeForm: 'working now',
  status: 'in_progress',
  delegation: {
    agent: 'worker',
    identity: RUNNING_IDENTITY,
    runId: RUNNING_RUN_ID,
    state: 'running',
  },
  blockedBy: [],
};
const COMPLETED_TASK = { id: 3, subject: 'Completed task', status: 'completed', blockedBy: [] };
const FAILED_TASK = { id: 4, subject: 'Failed task', status: 'failed', blockedBy: [] };
const DELETED_TASK = { id: 5, subject: 'Deleted task', status: 'deleted', blockedBy: [] };

function writeTasks(agentDir: string): Record<string, unknown> {
  const storePath = path.join(agentDir, 'po-task', 's1', 'tasks.json');
  const document = {
    version: 1,
    rev: 1,
    nextId: 6,
    tasks: [PENDING_TASK, RUNNING_TASK, COMPLETED_TASK, FAILED_TASK, DELETED_TASK],
  };
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(document));
  return document;
}
async function expectLatestPrompt(cockpit: { session: { received: Array<Record<string, unknown>> } }, message: string) {
  await expect
    .poll(() => cockpit.session.received.filter((frame) => frame.type === 'prompt').at(-1)?.message)
    .toBe(message);
}

test.use({ assets: 'synced' });
test.describe.configure({ mode: 'serial' });

test.beforeEach(({ cockpit }) => {
  setTeamRunsTempRoot(cockpit.teamTemp, (sessionId, payload) =>
    cockpit.publishSessionEvent('subagent_runs', sessionId, payload),
  );
  removeRunsScope('s1');
});

test.afterEach(() => removeRunsScope('s1'));

test('task Journey actions use accessible controls, v2 steering, and paged task frames', async ({ page, cockpit }) => {
  const now = Date.now();
  const taskDocument = writeTasks(cockpit.agentDir);
  writeRunStatus('s1', {
    version: 1,
    runId: RUNNING_RUN_ID,
    agent: 'worker',
    identity: RUNNING_IDENTITY,
    state: 'running',
    startedAt: now - 60_000,
    lastUpdate: now,
    task: 'Running task',
    cwd: '/workspace/po',
  });

  const steerRequests: Array<Record<string, unknown>> = [];
  await page.route('**/api/workspaces/*/sessions/s1/plugins/team/steer', async (route) => {
    steerRequests.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        requestId: 'steer-1',
        index: 0,
        state: 'delivered',
        message: 'Native child accepted the steer request.',
      }),
    });
  });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  publishRunStatuses('s1');
  cockpit.publishSessionEvent('task_graph', 's1', taskDocument);

  await expect(page.getByText('1 of 4 complete · 1 running')).toBeVisible();
  await expect(page.getByRole('progressbar', { name: '1 of 4 complete' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(edit|message agent|remove)$/i })).toHaveCount(0);

  const viewAll = page.getByTestId('activity-task-view-all');
  await expect(viewAll).toHaveText('View all 4');
  await viewAll.click();

  const sheet = page.getByRole('dialog', { name: 'All tasks' });
  await expect(sheet).toBeVisible();
  const failedRow = sheet.getByTestId('activity-task-row-4');
  const runningRow = sheet.getByTestId('activity-task-row-2');
  const pendingRow = sheet.getByTestId('activity-task-row-1');
  await expect(failedRow).toBeVisible();
  await expect(runningRow).toBeVisible();
  await expect(pendingRow).toBeVisible();
  await expect(sheet.getByTestId('activity-task-row-3')).toHaveCount(0);
  await expect(sheet.getByTestId('activity-task-row-5')).toHaveCount(0);

  // Task #1 is undelegated, so Message agent is omitted and Edit/Remove sit in the disclosure.
  await pendingRow.focus();
  await page.keyboard.press('Enter');
  const pendingDetail = page.getByRole('dialog', { name: 'Task #1' });
  await expect(pendingDetail).toBeVisible();
  await expect(pendingDetail.getByTestId('task-detail-open-message')).toHaveCount(0);

  const pendingDisclosure = pendingDetail.locator('summary', { hasText: 'Task details and actions' });
  await expect(pendingDisclosure).toBeVisible();
  await expect(pendingDetail.getByTestId('task-detail-open-edit')).toBeHidden();
  await pendingDisclosure.focus();
  await page.keyboard.press('Enter');
  await expect(pendingDetail.getByTestId('task-detail-open-edit')).toBeVisible();
  await expect(pendingDetail.getByTestId('task-detail-remove')).toBeVisible();

  await pendingDetail.getByTestId('task-detail-open-edit').click();
  await expect(pendingDetail.getByTestId('task-detail-subject-input')).toBeFocused();
  await pendingDetail.getByTestId('task-detail-description-input').fill('use the public API');
  await pendingDetail.getByTestId('task-detail-save').click();
  await expectLatestPrompt(
    cockpit,
    'Update task #1: set description to "use the public API". Change nothing else and keep the dependency graph valid.',
  );
  await expect(sheet).toBeVisible();
  await expect(pendingRow).toBeFocused();

  await page.keyboard.press('Space');
  await expect(pendingDetail).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();
  await expect(pendingRow).toBeFocused();

  // Task #2 matches a live po-team run by identity/runId: v2 steers directly with no parent prompt.
  await runningRow.click();
  const runningDetail = page.getByRole('dialog', { name: 'Task #2' });
  await expect(runningDetail).toBeVisible();
  await runningDetail.locator('summary', { hasText: 'Task details and actions' }).click();
  await expect(runningDetail.getByTestId('task-detail-remove')).toHaveCount(0);

  await runningDetail.getByTestId('task-detail-open-message').click();
  const message = runningDetail.getByTestId('task-detail-message-input');
  await expect(message).toBeFocused();
  await message.fill('check the edge case');
  await runningDetail.getByTestId('task-detail-send').click();
  await expect
    .poll(() => steerRequests)
    .toEqual([
      {
        runId: RUNNING_RUN_ID,
        message: 'check the edge case',
        liveOnly: true,
        expectedRunId: RUNNING_RUN_ID,
      },
    ]);
  expect(steerRequests).toHaveLength(1);
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(1);
  await expect(sheet).toBeVisible();

  // A live delegation cannot be removed. Remove the unassigned task instead.
  await pendingRow.click();
  await expect(pendingDetail).toBeVisible();
  await pendingDetail.locator('summary', { hasText: 'Task details and actions' }).click();
  await pendingDetail.getByTestId('task-detail-remove').click();
  await expect(pendingDetail.getByTestId('task-detail-confirm-remove')).toBeVisible();
  await expect(pendingDetail.getByTestId('task-detail-cancel-remove')).toBeVisible();
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(1);

  await pendingDetail.getByTestId('task-detail-cancel-remove').click();
  await expect(pendingDetail.getByTestId('task-detail-remove')).toBeVisible();
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(1);

  await pendingDetail.getByTestId('task-detail-remove').click();
  await pendingDetail.getByTestId('task-detail-confirm-remove').click();
  await expectLatestPrompt(
    cockpit,
    'Remove task #1. Also remove or repair every dependency that references it so the remaining task graph is valid.',
  );
  expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toHaveLength(2);
  await expect(sheet).toBeVisible();

  // Active tasks (including failed #4) remain visible; completed history (#3) expands separately, never deleted #5.
  await expect(failedRow).toBeVisible();
  const history = sheet.locator('[data-task-heading="history"]');
  await expect(history).toHaveAttribute('aria-expanded', 'false');
  await expect(sheet.getByTestId('activity-task-row-3')).toHaveCount(0);
  await history.click();
  await expect(history).toHaveAttribute('aria-expanded', 'true');
  const completedRow = sheet.getByTestId('activity-task-row-3');
  await expect(completedRow).toBeVisible();
  await expect(sheet.getByTestId('activity-task-row-5')).toHaveCount(0);

  await completedRow.click();
  const completedDetail = page.getByRole('dialog', { name: 'Task #3' });
  await expect(completedDetail).toBeVisible();
  await expect(completedDetail.getByTestId('task-detail-open-edit')).toHaveCount(0);
  await expect(completedDetail.getByTestId('task-detail-open-message')).toHaveCount(0);
  await expect(completedDetail.getByTestId('task-detail-remove')).toHaveCount(0);
});
