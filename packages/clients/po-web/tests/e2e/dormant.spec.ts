import { expect, test } from '../support/cockpit';

test.use({ sessionCount: 1, dormantSessionCount: 1, assets: 'synced' });

test('keeps saved history usable when automatic wake needs confirmation', async ({ page, cockpit }) => {
  await page.route('**/sessions/d1/revive', (route) =>
    route.fulfill({ status: 401, json: { action: 'session.create', error: 'Confirm first.' } }),
  );
  let wakes = 0;
  let sends = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/sessions/d1/revive')) wakes++;
    if (request.url().endsWith('/sessions/d1/submit')) sends++;
  });
  await page.goto(`${cockpit.url}/session/d1`);

  // A deferred visit must not retry on reconnect.
  const card = page.getByTestId('session-card-d1');
  await expect(card).toContainText('dormant-1');
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByText('saved history for d1')).toBeVisible();
  await expect(page.getByTestId('activity-agents')).toBeVisible();
  const restored = page.waitForResponse((response) => response.url().endsWith('/sessions/d1/sidebar') && response.ok());
  cockpit.session.dropClient();
  await restored;
  await page.getByTestId('composer-input').fill('continue this');
  await expect(page.getByTestId('activity-agents')).toBeVisible();
  await expect(page.getByTestId('activity-empty')).toBeHidden();
  expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
  expect(wakes).toBe(1);
  expect(sends).toBe(0);
  await page.getByTestId('composer-send').click();
  await expect
    .poll(
      () =>
        cockpit.sessions
          .find((session) => session.id === 'd1')
          ?.received.filter((frame) => frame.type === 'prompt' && frame.message === 'continue this').length,
    )
    .toBe(1);
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  await expect.poll(() => cockpit.sessions.some((session) => session.id === 'd1')).toBe(true);
  await expect(page.getByTestId('template-diagnostic')).toBeHidden();
  await expect(page.getByTestId('activity-error')).toBeHidden();
  expect(wakes).toBe(1);
  expect(sends).toBe(1);
});

test('wakes only the session opened from the rail', async ({ page, cockpit }) => {
  let wakes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/sessions/d1/revive')) wakes++;
  });
  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('composer-input')).toBeVisible();
  expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
  expect(wakes).toBe(0);

  await page.getByTestId('session-open-d1').click();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect.poll(() => cockpit.sessions.some((session) => session.id === 'd1')).toBe(true);
  expect(wakes).toBe(1);
});

test('does not request confirmation on visits and preserves a rejected send for explicit retry', async ({
  page,
  cockpit,
}) => {
  let wakes = 0;
  await page.route('**/sessions/d1/revive', (route) =>
    route.fulfill({ status: 401, json: { action: 'session.create', error: 'Confirm first.' } }),
  );
  await page.addInitScript(() => {
    Object.defineProperty(navigator.credentials, 'get', {
      value: () => {
        sessionStorage.setItem('passkey-requested', 'yes');
        throw new Error('Confirmation cancelled');
      },
    });
  });
  await page.route('**/sessions/d1/submit', async (route) => {
    wakes++;
    await route.fulfill({ status: 401, json: { action: 'session.create', error: 'Confirm first.' } });
  });
  await page.goto(`${cockpit.url}/session/d1`);
  const input = page.getByTestId('composer-input');
  await expect(page.getByText('saved history for d1')).toBeVisible();
  await page.getByTestId('session-open-s1').click();
  await expect(page).toHaveURL(/session\/s1/);
  await page.getByTestId('session-open-d1').click();
  await expect(page.getByText('saved history for d1')).toBeVisible();
  await input.fill('retry me');
  expect(wakes).toBe(0);
  expect(await page.evaluate(() => sessionStorage.getItem('passkey-requested'))).toBeNull();
  const send = page.getByTestId('composer-send');
  await send.click();
  await expect.poll(() => wakes).toBe(1);
  await expect(send).toBeEnabled();
  await expect(input).toHaveValue('retry me');
  expect(cockpit.sessions.some((session) => session.id === 'd1')).toBe(false);
  await page.unroute('**/sessions/d1/submit');
  await send.click();
  await expect(input).toHaveValue('');
  await expect.poll(() => cockpit.sessions.some((session) => session.id === 'd1')).toBe(true);
});
