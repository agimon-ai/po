import { expect, test } from '../support/cockpit';

test.use({ sessionCount: 2, dormantSessionCount: 1 });

for (const active of [false, true]) {
  test(`headless reconnect keeps ${active ? 'active' : 'idle'} work reachable without waking stopped sessions`, async ({
    page,
    cockpit,
  }) => {
    // This fixture drops the protocol connection, not a real CLI process.
    // realHeadlessRestart.test.ts owns SIGKILL and durable recovery verification.
    let wakes = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/sessions/d1/revive')) wakes++;
    });
    await page.route('**/sessions/d1/revive', (route) =>
      route.fulfill({ status: 401, json: { action: 'session.create', error: 'Confirm first.' } }),
    );
    await page.goto(`${cockpit.url}/session/d1`);
    await expect(page.getByTestId('session-card-d1')).toContainText('dormant-1');
    await expect(page.getByText('saved history for d1')).toBeVisible();
    await expect.poll(() => wakes).toBe(1);
    expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
    await page.getByTestId('session-open-s1').click();
    await cockpit.session.waitForAttach();
    if (active) {
      cockpit.session.emit({ type: 'agent_start' });
      await expect(page.getByTestId('composer-abort')).toBeVisible();
    } else {
      await expect(page.getByTestId('composer-abort')).toBeHidden();
    }

    const readsBefore = cockpit.session.received.filter((frame) => frame.type === 'get_state').length;
    cockpit.session.dropClient();
    cockpit.session.emit({ type: 'agent_settled' });
    await expect
      .poll(() => cockpit.session.received.filter((frame) => frame.type === 'get_state').length)
      .toBeGreaterThan(readsBefore);

    // Both the reconnected session and a second idle session still accept input.
    for (const session of cockpit.sessions.slice(0, 2)) {
      await page.getByTestId(`session-open-${session.id}`).click();
      const message = `responsive after reconnect: ${session.id}`;
      await page.getByTestId('composer-input').fill(message);
      await page.getByTestId('composer-send').click();
      await expect
        .poll(() => session.received.some((frame) => frame.type === 'prompt' && frame.message === message))
        .toBe(true);
    }

    const stopped = page.getByTestId('session-card-d1');
    expect(wakes).toBe(1);
    expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
    await expect(stopped).toContainText('dormant-1');
    await page.getByTestId('session-open-d1').click();
    await expect(page.getByTestId('dormant-session')).toBeHidden();
    await expect(page.getByText('saved history for d1')).toBeVisible();
    await expect(page.getByTestId('composer-input')).toBeEnabled();
    expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
    await expect(stopped).toContainText('dormant-1');
    await expect(page.getByTestId('template-diagnostic')).toBeHidden();
    await expect(page.getByTestId('activity-error')).toBeHidden();
  });
}
