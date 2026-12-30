import { expect, test } from '../support/cockpit';

test.use({ sessionCount: 2 });

test('renames a session through the agent and shows the name it reports back', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  const card = page.getByTestId('session-card-s1');
  await expect(card).toBeVisible();

  await card.hover();
  await page.getByTestId('session-menu-s1').click();
  await page.getByTestId('session-rename-s1').click();
  await page.getByTestId('session-name-input-s1').fill('gate-review');
  await page.keyboard.press('Enter');

  const sent = await cockpit.session.waitForCommand('set_session_name');
  expect(sent.name).toBe('gate-review');
  // The agent owns the name; the hub reads it back from state, like any page would.
  cockpit.session.emit({ type: 'response', command: 'get_state', success: true, data: { sessionName: 'gate-review' } });
  await expect(card).toContainText('gate-review');
});

test('renames the focused session by clicking its title in the top bar', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  // The title is the affordance: no menu, no second place to look.
  await page.getByTestId('session-title').click();
  await page.getByTestId('session-title-input').fill('gate-review');
  await page.keyboard.press('Enter');

  const sent = await cockpit.session.waitForCommand('set_session_name');
  expect(sent.name).toBe('gate-review');
  // The same door the rail's rename uses: the agent owns the name and reports
  // it back, so the title only changes once the session says so.
  cockpit.session.emit({ type: 'response', command: 'get_state', success: true, data: { sessionName: 'gate-review' } });
  await expect(page.getByTestId('session-title')).toContainText('gate-review');
});

test('leaves the name alone when a title edit is abandoned', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('session-title')).toHaveText('session-1');
  const before = await page.getByTestId('session-title').innerText();

  await page.getByTestId('session-title').click();
  await page.getByTestId('session-title-input').fill('not-this');
  await page.keyboard.press('Escape');

  await expect(page.getByTestId('session-title')).toHaveText(before);
});

test('lists every session in the rail with its ordinal', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);

  await expect(page.getByTestId('session-card-s1')).toBeVisible();
  await expect(page.getByTestId('session-card-s2')).toBeVisible();
  await expect(page.getByTestId('session-card-s1')).toContainText('session-1');
  await expect(page.getByTestId('session-card-s2')).toContainText('session-2');

  // The first session gets the focus, visibly.
  await expect(page.getByTestId('session-card-s1')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('session-card-s2')).toHaveAttribute('data-active', 'false');
});

test('updates a card live while its session is not focused', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('session-card-s1')).toHaveAttribute('data-active', 'true');

  cockpit.sessions[1].emit({ type: 'agent_start' });

  const status = page.getByTestId('session-card-s2').getByTestId('session-status');
  await expect(status).toContainText('running ·');
  // The focused timeline stays that of session one.
  await expect(page.getByTestId('timeline-empty')).toBeVisible();

  cockpit.sessions[1].emit({ type: 'agent_settled' });
  await expect(status).toContainText('done');
});

test('keeps background work accurate without focusing its session', async ({ page, cockpit }) => {
  const backgroundSession = cockpit.sessions[1];
  backgroundSession.emit({ type: 'agent_start' });
  backgroundSession.setBackgroundWorkActive(true);
  backgroundSession.emit({ type: 'agent_settled' });

  await page.goto(cockpit.sessionUrl);
  const activeCard = page.getByTestId('session-card-s1');
  const backgroundCard = page.getByTestId('session-card-s2');
  const status = backgroundCard.getByTestId('session-status');
  await expect(activeCard).toHaveAttribute('data-active', 'true');
  await expect(backgroundCard).toHaveAttribute('data-active', 'false');
  await expect(status).toHaveText('running');

  // Neither a prior visit nor a plugin channel is needed for live transitions.
  backgroundSession.setBackgroundWorkActive(false);
  await expect(status).toHaveText('done');
  backgroundSession.setBackgroundWorkActive(true);
  await expect(status).toHaveText('running');

  await backgroundCard.click();
  await expect(backgroundCard).toHaveAttribute('data-active', 'true');
  await activeCard.click();
  await expect(activeCard).toHaveAttribute('data-active', 'true');
  await expect(status).toHaveText('running');
  await page.reload();
  await expect(activeCard).toHaveAttribute('data-active', 'true');
  await expect(status).toHaveText('running');

  backgroundSession.setBackgroundWorkActive(null);
  await expect(status).toHaveText('status unavailable');
  backgroundSession.setBackgroundWorkActive(false);
  await expect(status).toHaveText('done');
});

test('switches focus by card click and by ordinal digit', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('session-card-s1')).toHaveAttribute('data-active', 'true');

  cockpit.sessions[1].emit({ type: 'agent_start' });
  cockpit.sessions[1].emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'from session two' },
  });
  cockpit.sessions[1].emit({ type: 'agent_settled' });

  await page.getByTestId('session-card-s2').click();
  await expect(page).toHaveURL(/\/session\/s2$/);
  // The timeline catches up from the hub's ring.
  await expect(page.getByTestId('entry-assistant')).toContainText('from session two');
  await expect(page.getByTestId('session-title')).toBeVisible();

  await page.keyboard.press('1');
  await expect(page).toHaveURL(/\/session\/s1$/);
  await expect(page.getByTestId('timeline-empty')).toBeVisible();
});

test('keeps unfinished composer input scoped to each session', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  const input = page.getByTestId('composer-input');

  await input.fill('draft for session one');
  await page.getByTestId('session-card-s2').click();
  await expect(page).toHaveURL(/\/session\/s2$/);
  await expect(input).toHaveValue('');

  await input.fill('draft for session two');
  await page.getByTestId('session-card-s1').click();
  await expect(input).toHaveValue('draft for session one');

  await page.getByTestId('session-card-s2').click();
  await expect(input).toHaveValue('draft for session two');
});

test('keeps both sessions usable while another authenticated client is attached', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('session-card-s1')).toHaveAttribute('data-active', 'true');

  const release = await cockpit.sessions[1].connectAnotherClient();

  await expect(page.getByTestId('refused-card')).toBeHidden();
  await expect(page.getByTestId('composer-input')).toBeEnabled();

  await page.getByTestId('session-card-s2').click();
  await cockpit.sessions[1].waitForAttach();
  await expect(page.getByTestId('refused-card')).toBeHidden();
  await expect(page.getByTestId('composer-input')).toBeEnabled();
  await release();
});

test('pins a session to the top without duplicating it, persists across reload, updates 1-9 shortcuts, and unpins', async ({
  page,
  cockpit,
}) => {
  await page.goto(cockpit.sessionUrl);
  const card2 = page.getByTestId('session-card-s2');
  await expect(card2).toBeVisible();
  await expect(page.getByTestId('pinned-sessions-section')).toHaveCount(0);

  await card2.hover();
  await page.getByTestId('session-menu-s2').click();
  await page.getByTestId('session-pin-s2').click();

  const pinnedSection = page.getByTestId('pinned-sessions-section');
  await expect(pinnedSection).toBeVisible();
  await expect(pinnedSection.getByTestId('session-card-s2')).toBeVisible();
  await expect(page.getByTestId('session-card-s2')).toHaveCount(1);

  await page.reload();
  await expect(pinnedSection).toBeVisible();
  await expect(pinnedSection.getByTestId('session-card-s2')).toBeVisible();
  await expect(page.getByTestId('session-card-s2')).toHaveCount(1);

  await pinnedSection.getByTestId('session-card-s2').click();
  await expect(page).toHaveURL(/\/session\/s2$/);

  await page.keyboard.press('2');
  await expect(page).toHaveURL(/\/session\/s1$/);
  await page.keyboard.press('1');
  await expect(page).toHaveURL(/\/session\/s2$/);

  await pinnedSection.getByTestId('session-card-s2').hover();
  await page.getByTestId('session-menu-s2').click();
  await page.getByTestId('session-pin-s2').click();
  await expect(page.getByTestId('pinned-sessions-section')).toHaveCount(0);
  await expect(page.getByTestId('session-card-s2')).toHaveCount(1);
});

test.describe('workspace coordinator pinning', () => {
  test.use({ sessionCount: 3, coordinatorSessionIndices: [1] });

  test('pins a workspace coordinator once, persists across reload, updates 1-9 shortcut order, and unpins cleanly', async ({
    page,
    cockpit,
  }) => {
    await page.goto(cockpit.sessionUrl);
    const coordCard = page.getByTestId('session-card-s2');
    await expect(coordCard).toBeVisible();
    // Coordinator is not implicitly pinned on initial load.
    await expect(page.getByTestId('pinned-sessions-section')).toHaveCount(0);

    // Pin session appears before the organization chart action inside the Coordinator's menu.
    await coordCard.hover();
    await page.getByTestId('session-menu-s2').click();
    const menuItems = page.locator('[role="menuitem"]');
    await expect(page.getByRole('menuitem', { name: 'Organization chart & decision controls' })).toBeVisible();
    const itemTestIds = await menuItems.evaluateAll((items) => items.map((item) => item.getAttribute('data-testid')));
    const pinIndex = itemTestIds.indexOf('session-pin-s2');
    const orgChartIndex = itemTestIds.indexOf('session-org-chart-s2');
    expect(pinIndex).toBeGreaterThanOrEqual(0);
    expect(orgChartIndex).toBeGreaterThan(pinIndex);
    await page.getByTestId('session-pin-s2').click();

    const pinnedSection = page.getByTestId('pinned-sessions-section');
    await expect(pinnedSection).toBeVisible();
    await expect(pinnedSection.getByTestId('session-card-s2')).toBeVisible();
    await expect(page.getByTestId('session-card-s2')).toHaveCount(1);

    // Survives reload and keeps click focus working.
    await page.reload();
    await expect(pinnedSection).toBeVisible();
    await expect(pinnedSection.getByTestId('session-card-s2')).toBeVisible();
    await expect(page.getByTestId('session-card-s2')).toHaveCount(1);
    await pinnedSection.getByTestId('session-card-s2').click();
    await expect(page).toHaveURL(/\/session\/s2$/);

    // Pinning a regular session next places it ahead of the Coordinator in newest-pin-first 1-9 shortcut order.
    const regularCard = page.getByTestId('session-card-s3');
    await regularCard.hover();
    await page.getByTestId('session-menu-s3').click();
    await page.getByTestId('session-pin-s3').click();
    await expect(pinnedSection.getByTestId('session-card-s3')).toBeVisible();

    await page.keyboard.press('1');
    await expect(page).toHaveURL(/\/session\/s3$/);
    await page.keyboard.press('2');
    await expect(page).toHaveURL(/\/session\/s2$/);
    await page.keyboard.press('3');
    await expect(page).toHaveURL(/\/session\/s1$/);

    // Unpin both and verify Pinned disappears and the Coordinator renders once in its base workspace position.
    await pinnedSection.getByTestId('session-card-s3').hover();
    await page.getByTestId('session-menu-s3').click();
    await page.getByTestId('session-pin-s3').click();
    await pinnedSection.getByTestId('session-card-s2').hover();
    await page.getByTestId('session-menu-s2').click();
    await page.getByTestId('session-pin-s2').click();

    await expect(page.getByTestId('pinned-sessions-section')).toHaveCount(0);
    await expect(page.getByTestId('session-card-s2')).toHaveCount(1);
  });
});
