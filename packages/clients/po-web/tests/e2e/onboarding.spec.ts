import path from 'node:path';

import { ensureStarterProfiles, STARTER_POS } from '@agimon-ai/po-web-dashboard/core';

import { expect, test } from '../support/cockpit';

// The rail folds session-less workspaces under Workspaces without sessions. These tests read the
// fixture workspace, so they start with that fold open, as a person who opened it once would.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('po.other-workspaces-open', 'true'));
});

// First run opens directly in the dashboard with the welcome panel whenever there is no session yet
// (TemplateHost). The composer and session title wait for the first session, while Settings and
// model setup remain reachable. The fixture's `cockpit.session` is sessions[0] and there is none
// here, so nothing in this block may touch it.
test.describe('first run, before any session', () => {
  test.use({ sessionCount: 0 });

  test('shows the dashboard welcome panel without an active composer, with Settings and model setup reachable', async ({
    page,
    cockpit,
  }) => {
    await page.goto(cockpit.url);
    await expect(page.getByTestId('onboarding')).toHaveCount(0);
    await expect(page.getByTestId('cockpit')).toBeVisible();
    await expect(page.getByTestId('welcome')).toBeVisible();
    await expect(page.getByTestId('welcome-new-session')).toBeVisible();

    // The composer, selection bar and session title wait for the first session.
    await expect(page.getByTestId('composer-input')).toHaveCount(0);
    await expect(page.getByTestId('selection-bar')).toHaveCount(0);
    await expect(page.getByTestId('session-title')).toHaveCount(0);

    await page.goto(`${cockpit.url}/settings`);
    await expect(page.getByTestId('settings-menu')).toBeVisible();
    await expect(page.getByTestId('onboarding')).toHaveCount(0);

    await page.getByTestId('settings-menu').getByTestId('settings-section-providers').click();
    await expect(page.getByTestId('settings-menu').getByTestId('settings-section-providers')).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByTestId('provider-tab-connections')).toBeVisible();
  });

  test('seeds all five starter Po profiles via ensureStarterProfiles, and lets Profiles message another starter', async ({
    page,
    cockpit,
  }) => {
    const request = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = input.startsWith('http') ? input : `${cockpit.url}${input}`;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const data = typeof init?.body === 'string' ? init.body : undefined;
      const response = await page.request.fetch(url, { method, headers, data });
      const body = await response.body();
      const status = response.status();
      const nullBody = status === 204 || status === 205 || status === 304;
      return new Response(nullBody ? null : new Uint8Array(body), {
        status,
        statusText: response.statusText(),
        headers: response.headers(),
      });
    };

    const everyday = STARTER_POS.find((entry) => entry.id === 'generalist')!;
    const failed = await ensureStarterProfiles(everyday, request, async () => undefined);
    expect(failed).toBeUndefined();

    const profilesResponse = await page.request.get(`${cockpit.url}/api/plugins/profile/launch-profiles`);
    expect(profilesResponse.ok()).toBe(true);
    const profilesBody = (await profilesResponse.json()) as { profiles: { name: string }[] };
    expect(profilesBody.profiles.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(['po', 'personal-po', 'dev-po', 'marketing-po', 'sales-po']),
    );

    const listSessions = async (): Promise<{ id: string; profile?: { name: string } }[]> => {
      const { workspaces } = (await (await page.request.get(`${cockpit.url}/api/workspaces`)).json()) as {
        workspaces: { id: string }[];
      };
      const groups = await Promise.all(
        workspaces.map(async ({ id }) => {
          const body = (await (
            await page.request.get(`${cockpit.url}/api/workspaces/${encodeURIComponent(id)}/sessions`)
          ).json()) as { sessions: { id: string; profile?: { name: string } }[] };
          return body.sessions;
        }),
      );
      return groups.flat();
    };
    expect(await listSessions()).toHaveLength(0);

    await page.goto(`${cockpit.url}/page/profiles`);
    await page.getByRole('button', { name: /Tuck \(Dev\)/u }).click();
    await expect(page.getByRole('tab', { name: /^Organization$/u })).toBeVisible();
    await page.getByRole('button', { name: /^Start chat$/u }).click();

    await expect(page).toHaveURL(/\/session\/[0-9a-f-]{36}$/, { timeout: 15_000 });
    const newSessionId = page.url().split('/').at(-1);
    expect((await listSessions()).find((session) => session.id === newSessionId)?.profile?.name).toBe('dev-po');
  });

  test.describe('without any admitted workspace', () => {
    test.use({ workspaceCount: 0 });

    test('still shows the dashboard welcome panel without an active composer, with Settings and model setup reachable', async ({
      page,
      cockpit,
    }) => {
      await page.goto(cockpit.url);
      await expect(page.getByTestId('onboarding')).toHaveCount(0);
      await expect(page.getByTestId('cockpit')).toBeVisible();
      await expect(page.getByTestId('welcome')).toBeVisible();
      await expect(page.getByTestId('welcome-new-session')).toBeVisible();
      await expect(page.getByTestId('composer-input')).toHaveCount(0);
      await expect(page.getByTestId('selection-bar')).toHaveCount(0);
      await expect(page.getByTestId('session-title')).toHaveCount(0);

      await page.goto(`${cockpit.url}/settings/providers`);
      await expect(page.getByTestId('settings-menu')).toBeVisible();
      await expect(page.getByTestId('settings-menu').getByTestId('settings-section-providers')).toHaveAttribute(
        'aria-current',
        'page',
      );
      await expect(page.getByTestId('provider-tab-connections')).toBeVisible();
      await expect(page.getByTestId('onboarding')).toHaveCount(0);
    });
  });
});

// What first run left out waits in the first chat, never in Settings, and the person can hide it.
test('the first chat carries the setup checklist, and hiding it lasts', async ({ page, cockpit }) => {
  const sessionId = cockpit.session.id;
  await page.addInitScript((id) => {
    window.localStorage.setItem(
      'po.firstSessionWelcome',
      JSON.stringify({ sessionId: id, poId: 'generalist', name: '', interests: '' }),
    );
  }, sessionId);
  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('setup-checklist')).toBeVisible();
  await expect(page.getByText(/Finish setting up · \d of \d done/u)).toBeVisible();
  await expect(page.getByTestId('setup-choose-po')).toHaveCount(0);
  await expect(page.getByTestId('composer-input')).toBeVisible();

  await page.getByTestId('setup-checklist-hide').click();
  await expect(page.getByTestId('setup-checklist')).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  await expect(page.getByTestId('setup-checklist')).toHaveCount(0);

  await page.goto(`${cockpit.url}/settings/setup`);
  await expect(page.getByTestId('setup-settings')).toHaveCount(0);
});

test('offers workspace-free creation without changing workspace-specific creation or admission', async ({
  page,
  cockpit,
}) => {
  await page.goto(cockpit.sessionUrl);
  const workspace = page.locator('[data-testid^="workspace-group-"]');
  await expect(workspace).toBeVisible();

  await page.getByTestId('session-create-menu').click();
  await page.getByTestId('new-session-open').click();
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
  await expect(page.getByTestId('new-session-dialog')).not.toContainText(cockpit.workspaces[0]!.root);
  await expect(page.getByTestId('add-workspace-dialog')).toBeHidden();
  await page.keyboard.press('Escape');

  await page.getByTestId('session-create-menu').click();
  await page.getByTestId('add-workspace-open').click();
  await expect(page.getByTestId('add-workspace-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('add-workspace-dialog')).toBeHidden();

  await page.keyboard.press('Control+t');
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
  await page.keyboard.press('Escape');

  await workspace.locator('[data-testid^="workspace-new-session-"]').click();
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
  // The workspace's own dialog names the workspace it creates in.
  await expect(page.getByTestId('new-session-dialog')).toContainText(path.basename(cockpit.workspaces[0]!.root));
});

test('creates workspace-free sessions as plain rows and preserves them after reload', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await page.getByTestId('session-create-menu').click();
  await page.getByTestId('new-session-open').click();
  await page.getByTestId('new-session-name').fill('Weekend plans');
  await page.getByTestId('new-session-create').click();
  await expect(page).toHaveURL(/\/session\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  await expect(page.getByTestId('composer-input')).toBeVisible();

  const plain = page.locator('[data-testid^="session-group-"]');
  await expect(plain).toContainText('Weekend plans');
  const first = cockpit.sessions.find((session) => page.url().endsWith(session.id))!;
  const backingRoot = cockpit.workspaces.find(({ id }) => id === 'e2e-session-workspace')!.root;
  await expect(page.locator('[data-testid^="workspace-group-"]')).toHaveCount(1);
  await expect(page.locator('body')).not.toContainText(backingRoot);
  await expect(page.getByTestId('workspace-menu-e2e-session-workspace')).toHaveCount(0);

  await page.getByTestId('session-create-menu').click();
  await page.getByTestId('new-session-open').click();
  await page.getByTestId('new-session-name').fill('Travel options');
  await page.getByTestId('new-session-create').click();
  await expect(plain).toContainText('Travel options');
  await expect(page).not.toHaveURL(new RegExp(`/session/${first.id}$`));
  const second = cockpit.sessions.find((session) => page.url().endsWith(session.id))!;
  expect(second.cwd).not.toBe(first.cwd);
  expect(second.cwd.startsWith(`${backingRoot}/`)).toBe(true);
  expect(first.cwd.startsWith(`${backingRoot}/`)).toBe(true);

  await page.reload();
  await expect(plain).toContainText('Weekend plans');
  await expect(plain).toContainText('Travel options');
  await expect(page.locator('body')).not.toContainText(backingRoot);
});

test('starting a session in a workspace hands the column to its conversation', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  const workspace = page.locator('[data-testid^="workspace-group-"]');
  await expect(workspace).toBeVisible();

  await workspace.locator('[data-testid^="workspace-new-session-"]').click();
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
  await page.getByTestId('new-session-create').click();

  await expect(page).toHaveURL(/\/session\/[0-9a-f-]{36}$/, { timeout: 15_000 });
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  await expect(page.getByTestId('composer-input')).toBeVisible();
});

test('adds a workspace by name alone, after browsing the server folders', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await page.getByTestId('session-create-menu').click();
  await page.getByTestId('add-workspace-open').click();
  const dialog = page.getByTestId('add-workspace-dialog');
  await expect(dialog).toBeVisible();

  // The folder browser walks the server's folders and fills the path with the choice.
  await page.getByTestId('add-workspace-browse').click();
  await expect(page.getByTestId('folder-browser')).toBeVisible();
  await page.getByTestId('folder-browser-select').click();
  await expect(page.getByTestId('folder-browser')).toBeHidden();
  await expect(page.getByTestId('add-workspace-root')).not.toHaveValue('');

  // With no path, the name alone asks for the default folder.
  await page.getByTestId('add-workspace-root').fill('');
  await page.getByTestId('add-workspace-name').fill('Notes');
  await expect(page.getByTestId('add-workspace-default-hint')).toContainText('~/.po/workspace/Notes');
  await page.getByTestId('add-workspace-confirm').click();

  await expect(dialog).toBeHidden();
  await expect(page.locator('[data-testid^="workspace-group-"]').filter({ hasText: 'Notes' })).toBeVisible();
});

test('opens the creation menu with the keyboard, dismisses it, and opens each existing dialog', async ({
  page,
  cockpit,
}) => {
  await page.goto(cockpit.sessionUrl);
  const trigger = page.getByTestId('session-create-menu');
  await expect(page.getByTestId('add-workspace-open')).toBeHidden();
  await trigger.focus();
  await page.keyboard.press('ArrowDown');
  // Workspace and session lead the menu; the items after them belong to other features.
  await expect(page.getByRole('menuitem').nth(0)).toHaveText('Create workspace');
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Create session without a workspace');
  await expect(page.getByRole('menuitem', { name: 'Create workspace', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Create session without a workspace', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(page.getByTestId('new-session-dialog')).toBeHidden();
  await trigger.click();
  // Radix starts listening for outside clicks a tick after the menu opens, so a click in that gap is
  // ignored; click again until it closes. It hides the rest of the page from roles, so the click goes by test id.
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(async () => {
    await page.getByTestId('timeline').click({ force: true, position: { x: 4, y: 4 } });
    await expect(page.getByRole('menu')).toBeHidden({ timeout: 1_000 });
  }).toPass();
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Create workspace', exact: true }).click();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(page.getByTestId('add-workspace-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Create session without a workspace', exact: true }).click();
  await expect(page.getByRole('menu')).toBeHidden();
  await expect(page.getByTestId('new-session-dialog')).toBeVisible();
});
