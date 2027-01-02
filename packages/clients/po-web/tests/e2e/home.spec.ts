import { expect, test } from '../support/cockpit';

test.use({
  // A raw array of objects is interpreted as a Playwright fixture tuple.
  sessionProfiles: [[{ name: 'session-1', profile: 'po' }], { scope: 'test' }],
  coordinatorSessionIndices: [0],
});

// The disposable cockpit host registers the session's profile label without
// seeding a profile file or applied source identity on disk.
test.beforeEach(async ({ page, cockpit }) => {
  await page.route(
    (url) => url.pathname.endsWith('/plugins/profile/management'),
    (route) =>
      route.fulfill({
        json: {
          profiles: [
            {
              name: 'po',
              origin: 'personal',
              sourceId: 'files',
              kind: 'explicit',
              isDefault: false,
              editableSections: [],
            },
          ],
          default: null,
          readiness: 'ready',
        },
      }),
  );
  await page.route(
    (url) => url.pathname.endsWith('/plugins/profile/management/profile'),
    (route) =>
      route.fulfill({
        json: {
          name: 'po',
          origin: 'personal',
          sourceId: 'files',
          kind: 'explicit',
          isDefault: false,
          editableSections: [],
          envKeys: [],
          persona: [],
          revisions: {},
        },
      }),
  );
  await page.route(
    (url) => url.pathname === '/api/profile-organization',
    (route) => {
      const workspaceId = new URL(route.request().url()).searchParams.get('workspace');
      const workspace = cockpit.workspaces[0]!;
      return route.fulfill({
        json: {
          revision: 1,
          profile: { name: 'po', origin: 'personal', sourceId: 'files' },
          scope: workspaceId ? 'workspace' : 'host',
          ...(workspaceId ? { workspaceId } : {}),
          coverage: 'complete',
          unattributedBots: 0,
          workspaces: [
            {
              workspaceId: workspace.id,
              available: true,
              bots: [
                {
                  sessionId: cockpit.session.id,
                  name: 'session-1',
                  state: 'live',
                  coordinator: true,
                  reporting: { status: 'implicit-home' },
                  coordinates: [],
                },
              ],
            },
          ],
        },
      });
    },
  );
});
test('Home keeps workspace and personal profiles with the same name distinct', async ({ page, cockpit }) => {
  const workspace = cockpit.workspaces[0]!;
  await page.goto(cockpit.url);
  const home = page.getByTestId('home-page');
  await expect(home.getByRole('button', { name: 'po Personal' })).toBeVisible();
  // The fixture workspace has no saved name, so its row falls back to the folder name.
  await home.getByRole('button', { name: 'po workspaces' }).click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('workspace') === workspace.id && url.searchParams.get('item') === 'po',
  );
  await expect(page.getByTestId('plugin-page-profiles')).toBeVisible();
  await page.goBack();
  await home.getByRole('button', { name: 'po Personal' }).click();
  await expect(page).toHaveURL((url) => !url.searchParams.has('workspace') && url.searchParams.get('item') === 'po');
});

test('lands on Home, opens a plugin card, and returns through the Home row', async ({ page, cockpit }) => {
  await page.goto(cockpit.url);

  await expect(page.getByTestId('home-page')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${cockpit.url}/?$`, 'u'));
  await expect(page.getByTestId('home-open')).toHaveAttribute('aria-current', 'page');

  await page.getByTestId('home-page').getByRole('button', { name: 'Open Calendar' }).click();
  await expect(page).toHaveURL(/\/page\/calendar$/u);
  await expect(page.getByTestId('plugin-page-calendar')).toBeVisible();
  await expect(page.getByTestId('home-open')).not.toHaveAttribute('aria-current', 'page');

  await page.getByTestId('home-open').click();
  await expect(page.getByTestId('home-page')).toBeVisible();

  await page.getByTestId(`session-open-${cockpit.session.id}`).click();
  await expect(page).toHaveURL(new RegExp(`/session/${cockpit.session.id}$`, 'u'));
  await expect(page.getByTestId('home-page')).toHaveCount(0);
});

test('opens a reporting review from Home, refuses a stale write, and returns to its trigger', async ({
  page,
  cockpit,
}) => {
  const workspace = cockpit.workspaces[0]!;
  const token = '"reviewed-outcome"';
  const review = {
    coordinatorWorkspaceId: workspace.id,
    root: workspace.root,
    pinnedMemberIds: ['saved-member'],
    proposedMemberIds: ['new-member'],
    unavailableWorkspaceIds: [],
    approvePreview: [
      { workspaceId: 'new-member', status: 'suspended' },
      { workspaceId: 'saved-member', status: 'implicit-home' },
    ],
    clearPreview: [{ workspaceId: 'saved-member', status: 'implicit-home' }],
    permittedActions: { approve: true, clear: true },
    reviewToken: token,
  };
  await page.route('**/api/workspace-coordination', (route) =>
    route.fulfill({
      json: {
        revision: 1,
        homeSeat: { status: 'unassigned' },
        workspaces: [
          {
            id: workspace.id,
            available: true,
            seat: { status: 'live', sessionId: cockpit.session.id, name: 'session-1' },
            reporting: { status: 'implicit-home' },
          },
        ],
        reviews: [review],
      },
    }),
  );
  let writes = 0;
  await page.route(`**/api/workspaces/${workspace.id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    writes += 1;
    expect(route.request().headers()['if-match']).toBe(token);
    expect(route.request().postDataJSON()).toEqual({ coordination: { members: ['new-member'] } });
    await route.fulfill({ status: 412, json: { error: 'The reviewed outcome changed.' } });
  });

  await page.goto(cockpit.url);
  const reviewChange = page.getByRole('link', { name: 'Review change', exact: true });
  await reviewChange.focus();
  const homeScroll = page.locator('[data-scroll-restoration-id="home-page"]');
  // Keep the fixture scrollable when Home remounts on Back.
  await page.addStyleTag({
    content: '[data-scroll-restoration-id="home-page"]::after { content: ""; flex: 0 0 100vh; }',
  });
  // Wait for the scroll event so TanStack Router tracks this container before navigation.
  await homeScroll.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        element.addEventListener('scroll', () => resolve(), { once: true });
        element.scrollTo(0, 80);
      }),
  );
  await expect.poll(() => homeScroll.evaluate((element) => element.scrollTop)).toBe(80);
  await reviewChange.press('Enter');
  await expect(page).toHaveURL(/\/page\/profiles\?/u);
  await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('organization');
  await expect
    .poll(() => JSON.parse(new URL(page.url()).searchParams.get('chart') ?? '{}'))
    .toMatchObject({
      workspace: workspace.id,
      review: workspace.id,
      view: 'canvas',
    });
  await expect(page.getByTestId('plugin-page-profiles')).toBeVisible();
  const sessionsRail = page.getByRole('complementary', { name: 'Sessions' });
  await expect(sessionsRail.getByRole('link', { name: /^Organization chart/u })).toHaveCount(0);
  await expect(page.getByTestId('home-open')).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByText(/Added · new-member · Reporting is paused/u)).toBeVisible();

  await page.getByRole('button', { name: 'Clear repository approval', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/saved-member/u)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toBe(0);

  const approve = page.getByRole('button', { name: 'Approve these 1 workspaces' });
  await approve.click();
  await expect(page.getByText('The reviewed outcome changed.', { exact: true })).toBeVisible();
  await expect(approve).toBeDisabled();
  expect(writes).toBe(1);
  await page.goBack();
  await expect(reviewChange).toBeFocused();
  await expect.poll(() => homeScroll.evaluate((element) => element.scrollTop)).toBe(80);

  await page.goto(`${cockpit.url}/workspace/${encodeURIComponent(workspace.id)}`);
  const chartTile = page.getByRole('link', { name: 'View in organization canvas', exact: true });
  await chartTile.focus();
  await chartTile.press('Enter');
  await expect(page).toHaveURL(/\/page\/profiles\?/u);
  await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('organization');
  await expect
    .poll(() => JSON.parse(new URL(page.url()).searchParams.get('chart') ?? '{}'))
    .toMatchObject({
      workspace: workspace.id,
      view: 'canvas',
    });
  await expect(
    page.getByTestId('plugin-page-profiles').getByRole('region', { name: 'Organization chart' }),
  ).toBeVisible();
  await page.goBack();
  await expect(chartTile).toBeFocused();
});

test('recovers the chart, filters by keyboard, and confirms a clear against the reviewed revision', async ({
  page,
  cockpit,
}) => {
  const workspace = cockpit.workspaces[0]!;
  const token = '"clear-outcome"';
  let offline = true;
  let writes = 0;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  let readbackSuperseded = false;
  await page.route('**/api/hosts', (route) =>
    route.fulfill({
      json: {
        hosts: [{ hostKey: 'remote-host', hostId: 'remote-host', origin: 'http://127.0.0.1:1', label: 'Studio Mac' }],
      },
    }),
  );
  await page.route('**/api/workspace-coordination', async (route) => {
    if (offline) return route.abort('internetdisconnected');
    if (writes && !readbackSuperseded) {
      readbackSuperseded = true;
      // A background refresh can cancel the write's readback while it is still in flight.
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      return route.abort();
    }
    return route.fulfill({
      json: {
        revision: writes + 1,
        homeSeat: { status: 'unassigned' },
        workspaces: [
          {
            id: workspace.id,
            available: true,
            seat: { status: 'live', sessionId: cockpit.session.id, name: 'session-1' },
            reporting: { status: 'implicit-home' },
          },
        ],
        reviews: writes
          ? []
          : [
              {
                coordinatorWorkspaceId: workspace.id,
                root: workspace.root,
                pinnedMemberIds: ['saved-member'],
                proposedMemberIds: [],
                unavailableWorkspaceIds: [],
                unresolvedError: 'The repository declaration could not be read.',
                approvePreview: [],
                clearPreview: [
                  { workspaceId: 'saved-member', status: 'approved', coordinatorWorkspaceId: 'other-workspace' },
                ],
                permittedActions: { approve: false, clear: true },
                reviewToken: token,
              },
            ],
      },
    });
  });
  await page.route(`**/api/workspaces/${workspace.id}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    expect(route.request().headers()['if-match']).toBe(token);
    expect(route.request().postDataJSON()).toEqual({ coordination: null });
    writes += 1;
    await route.fulfill({ status: 204 });
  });

  const listChart = JSON.stringify({ host: 'local', workspace: workspace.id, view: 'list' });
  await page.goto(
    `${cockpit.url}/page/profiles?item=po&tab=organization&workspace=${encodeURIComponent(workspace.id)}&chart=${encodeURIComponent(listChart)}`,
  );
  const profiles = page.getByTestId('plugin-page-profiles');
  const chart = profiles.getByRole('region', { name: 'Organization chart' });
  await expect(chart.getByText(/is offline\.$/u)).toBeVisible();
  offline = false;
  await chart.getByRole('button', { name: 'Retry host' }).click();
  await expect(chart.getByText(/is offline\.$/u)).toHaveCount(0);
  await expect(chart.locator('button[aria-current="true"]')).toHaveAttribute('aria-expanded', 'true');
  await chart.getByRole('button', { name: 'Canvas', exact: true }).click();
  await expect
    .poll(() => JSON.parse(new URL(page.url()).searchParams.get('chart') ?? '{}'))
    .toMatchObject({
      workspace: workspace.id,
      view: 'canvas',
    });

  await page.getByTestId('home-open').click();
  const hostFilter = page.getByRole('combobox', { name: 'Filter by host' });
  await expect(hostFilter).toContainText('All locations');
  await hostFilter.focus();
  await hostFilter.press('ArrowDown');
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option', { name: 'All locations' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('option', { name: 'This host' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('option', { name: 'Studio Mac' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(hostFilter).toContainText('Studio Mac');
  await expect(page.getByRole('link', { name: 'Review change', exact: true })).toHaveCount(0);
  await hostFilter.press('ArrowDown');
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option', { name: 'Studio Mac' })).toBeFocused();
  await page.keyboard.press('Home');
  await expect(page.getByRole('option', { name: 'All locations' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(hostFilter).toContainText('All locations');

  await page.getByRole('link', { name: 'Review change', exact: true }).click();
  const clear = chart.getByRole('button', { name: 'Clear repository approval', exact: true });
  await expect(chart.getByText('The repository declaration could not be read.')).toBeVisible();
  await clear.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/saved-member · Reports to other-workspace/u)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(clear).toBeFocused();
  expect(writes).toBe(0);
  await clear.click();
  await dialog.getByRole('button', { name: 'Confirm clear approval' }).click();
  await expect(chart.getByText('Repository approval cleared.')).toBeVisible();
  expect(writes).toBe(1);
  await page.goto(`${cockpit.url}/workspace/${encodeURIComponent(workspace.id)}`);
  await expect(page.getByRole('link', { name: 'View in organization canvas', exact: true })).toBeVisible();
});

test('opens the host Brain and session Peers on the disposable cockpit host', async ({ page, cockpit }) => {
  await page.goto(`${cockpit.url}/page/brain`);
  const brain = page.getByTestId('plugin-page-brain');
  await expect(brain.getByText('Host snapshot', { exact: true })).toBeVisible();
  await expect(brain.getByRole('tab', { name: 'Peers', exact: true })).toHaveCount(0);
  await page.goto(`${cockpit.url}/workspace/${encodeURIComponent(cockpit.workspaces[0]!.id)}`);
  await page.getByRole('link', { name: 'View in organization canvas', exact: true }).click();
  const profiles = page.getByTestId('plugin-page-profiles');
  const chart = profiles.getByRole('region', { name: 'Organization chart' });
  await expect(chart).toBeVisible();
  const openSession = chart.getByRole('button', { name: 'Open assistant session', exact: true });
  await expect(openSession).toBeVisible();
  await openSession.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/session/${cockpit.session.id}$`, 'u'));
  await page.goBack();
  await expect(openSession).toBeVisible();
  await openSession.press('Enter');
  await cockpit.session.waitForAttach();
  await page.getByTestId('dock-tab-help').click({ timeout: 10_000 });
  await page.getByRole('button', { name: /Po Brain/u }).click();
  await page.getByRole('tab', { name: 'All', exact: true }).click();
  await expect(page.getByText('No other reachable sessions yet.')).toBeVisible();
  await page.getByRole('tab', { name: 'Peers', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Peers', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Reading peer information…')).toHaveCount(0);
  await expect(page.getByText('No other reachable sessions yet.')).toBeVisible();
});
