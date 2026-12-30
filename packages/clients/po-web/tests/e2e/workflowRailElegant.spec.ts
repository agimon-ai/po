import { expect, test } from '../support/cockpit';

// Default template is Elegant; synced assets load po-workflow's web bundle and host po/db store.
const RELEASE_HARDENING_DEFINITION = {
  name: 'Release Hardening',
  description: 'Verifies build, tests, and release readiness.',
  jobs: {
    research: { steps: [{ name: 'map the risk surface', run: 'true' }] },
    build: {
      needs: ['research'],
      steps: [
        { name: 'resolve inputs', run: 'true' },
        { name: 'verify build', run: 'true' },
      ],
    },
  },
};

test.use({
  assets: 'synced',
  seedWorkflows: {
    run: async ({ seedWorkflowRun }) => {
      const at = new Date().toISOString();
      await seedWorkflowRun({
        workspace: 'default',
        stage: 'running',
        runKey: 'release-hardening',
        ownerSessionId: 's1',
        workflowDescription: RELEASE_HARDENING_DEFINITION.description,
        configuration: { workflow: RELEASE_HARDENING_DEFINITION },
        record: {
          env: { PO_SESSION_ID: 's1' },
          displayName: 'Release Hardening',
          workflowName: 'Release Hardening',
        },
        progress: [
          { type: 'job', status: 'running', job: 'research', index: 0, total: 2, at },
          { type: 'step', status: 'completed', job: 'research', step: 'map the risk surface', at },
          { type: 'job', status: 'completed', job: 'research', at },
          { type: 'job', status: 'running', job: 'build', index: 1, total: 2, at },
          { type: 'step', status: 'running', job: 'build', step: 'resolve inputs', at },
        ],
      });
    },
  },
});

test('reads a po/db seeded workflow run in the Elegant workflow dock with description and progress', async ({
  page,
  cockpit,
}) => {
  const definition = RELEASE_HARDENING_DEFINITION;
  // Assert the bound po/db workflow store holds the seeded generation before driving the UI.
  const seeded = await cockpit.listSeededWorkflowRuns('default');
  expect(seeded.map((run) => run.runKey)).toContain('release-hardening');

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('session-card-s1')).toBeVisible();
  await page.getByTestId('dock-tab-workflow').click();
  await expect(page.getByTestId('workflow-dock-run')).toContainText('Release Hardening');
  await expect(page.getByTestId('workflow-dock-run')).toContainText(definition.description);
  await expect(page.getByTestId('workflow-dock-state')).toHaveAttribute('data-run-state', 'running');
  await expect(page.getByTestId('workflow-dock-active-resolve inputs')).toBeVisible();
});
