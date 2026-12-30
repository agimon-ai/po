import { expect, test } from '../support/cockpit';

const NOW = Date.now();

const view = (escalations: unknown[]) => ({
  sessionId: 's1',
  reviewers: [
    {
      reviewerId: 'code',
      label: 'Code',
      escalateAfter: 3,
      state: escalations.length ? 'needs-you' : 'clean',
      summary: '',
      findings: [],
      updatedAt: NOW,
    },
    {
      reviewerId: 'story',
      label: 'Story',
      escalateAfter: 'never',
      state: 'clean',
      summary: '',
      findings: [],
      updatedAt: NOW,
    },
  ],
  escalations,
  accepted: [],
  totals: { handled: 2, suggestions: 0, needsYou: escalations.length },
  updatedAt: NOW,
});

const repeat = {
  id: 'code-1',
  kind: 'repeat',
  reviewerId: 'code',
  fingerprints: ['a'],
  rounds: [1, 2, 3],
  why: 'The same problem came back after 3 rounds of fixes',
  title: 'An error keeps coming back in reviewGuard.ts',
  pausedAt: NOW,
};

test.describe('review card and attention', () => {
  test.use({ assets: 'synced', viewport: { width: 1040, height: 844 }, reducedMotion: 'reduce' });

  test('one escalation counts once and the heading opens the Review tab on it', async ({ page, cockpit }) => {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await expect(page.getByTestId('composer-input')).toBeVisible();

    cockpit.publishSessionEvent('review_activity', cockpit.session.id, view([repeat]));
    cockpit.publishAsks(cockpit.session.id, 1, 'review');

    const card = page.getByTestId('activity-review');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('review-card-body')).toHaveAttribute('data-state', 'needs-you');
    await expect(card).toContainText('Open Review to decide');
    await expect(card.getByTestId('review-reviewer-strip').getByRole('listitem')).toHaveCount(2);
    // The dock tab and the rail row each count the one escalation once.
    await expect(page.getByRole('tab', { name: 'Activity, 1 waiting for you' })).toBeVisible();
    await expect(page.getByRole('button', { name: /session-1 .*, 1 waiting for you/ })).toBeVisible();

    await page.getByTestId('activity-open-review').click();
    const item = page.getByTestId('review-needs-you-item');
    await expect(item).toBeVisible();
    await expect(item.getByRole('button', { name: 'Give Po guidance' })).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('review-tab.png') });

    cockpit.publishSessionEvent('review_activity', cockpit.session.id, view([]));
    cockpit.publishAsks(cockpit.session.id, 0, 'review');
    await expect(page.getByRole('tab', { name: 'Activity', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /waiting for you/ })).toHaveCount(0);
    await expect(card.getByTestId('review-card-body')).toHaveAttribute('data-state', 'clean');
  });
});
