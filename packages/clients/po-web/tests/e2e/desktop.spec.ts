import { expect, test } from '../support/cockpit';

const DESKTOP = 'po-template-desktop';

test.use({ assets: 'synced', sessionCount: 2, viewport: { width: 1280, height: 800 } });

test('Desktop opens sessions in windows, snaps one to an edge, keeps the layout and reads the other along', async ({
  page,
  cockpit,
}) => {
  await page.goto(`${cockpit.url}/settings/appearance`);
  await page.getByTestId('appearance-tab-template').click();
  await page.getByTestId(`template-${DESKTOP}`).click();
  await expect(page.locator('[data-template]')).toHaveAttribute('data-template', DESKTOP);

  // The focused session opens in a window that fills the free space, with the composer.
  await page.goto(cockpit.sessionUrl);
  const first = page.getByTestId('desktop-window-session:s1');
  await expect(first).toBeVisible();
  await expect(first.getByTestId('composer-input')).toBeVisible();
  const surface = await page.locator('[data-desktop-surface]').boundingBox();
  const filled = await first.boundingBox();
  expect(surface).not.toBeNull();
  expect(filled?.width).toBeGreaterThan((surface?.width ?? 0) * 0.95);

  // Dragging the title to the left edge snaps the window to the left half.
  const title = first.locator('header');
  const grip = await title.boundingBox();
  if (grip === null || surface === null) throw new Error('The window title or desktop is not laid out');
  await page.mouse.move(grip.x + 24, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(surface.x + 120, surface.y + surface.height / 2, { steps: 8 });
  await page.mouse.move(surface.x + 2, surface.y + surface.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await first.boundingBox())?.width ?? 0).toBeLessThan(surface.width * 0.55);

  // The layout survives a reload.
  await page.reload();
  await expect(first).toBeVisible();
  await expect.poll(async () => (await first.boundingBox())?.width ?? 0).toBeLessThan(surface.width * 0.55);

  // The Po menu opens the second session; it takes the focus and the first reads along.
  await page.getByTestId('desktop-po-button').click();
  // Each row's three-dot button opens the session's actions; Rename asks in a dialog that outlives the menu.
  await page.getByTestId('desktop-menu-session-actions-s2').click();
  await expect(page.getByTestId('desktop-menu-session-actions-list-s2')).toContainText('Restart');
  await page.getByTestId('desktop-session-rename-s2').click();
  const rename = page.getByTestId('desktop-session-rename-dialog');
  await expect(rename.getByTestId('desktop-session-name-input')).toHaveValue(/\S/);
  await rename.getByRole('button', { name: 'Cancel' }).click();
  await expect(rename).toHaveCount(0);
  // A workspace heading has its own three-dot menu, as in Elegant and Advanced; Delete asks first.
  await page.getByTestId('desktop-po-button').click();
  const workspaceActions = page
    .locator('[data-testid^="desktop-workspace-actions-"]:not([data-testid*="-list-"])')
    .first();
  await workspaceActions.click();
  const workspaceList = page.locator('[data-testid^="desktop-workspace-actions-list-"]');
  await expect(workspaceList).toContainText('Resume session');
  await expect(workspaceList).toContainText('Workspace settings');
  await workspaceList.locator('[data-testid^="desktop-workspace-delete-"]').click();
  const deleteDialog = page.getByTestId('desktop-workspace-delete-dialog');
  await expect(deleteDialog).toContainText('stay on disk');
  await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(deleteDialog).toHaveCount(0);
  await page.getByTestId('desktop-po-button').click();
  await page.getByTestId('desktop-menu-session-s2').click();
  const second = page.getByTestId('desktop-window-session:s2');
  await expect(second.getByTestId('composer-input')).toBeVisible();
  await expect(first.getByTestId('composer-input')).toHaveCount(0);
  await expect(first).toContainText('Click to focus and reply');

  // Closing a read-only window closes that window; the focused session stays where it is.
  await first.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(first).toHaveCount(0);
  await expect(second.getByTestId('composer-input')).toBeVisible();
  await expect(page).toHaveURL(/\/session\/s2/);

  // A stack's bar button shows the profile and the session's name; hovering it adds the details.
  const stackButton = page.getByTestId('desktop-bar-session:s2');
  await expect(stackButton.locator('[data-slot="avatar"]')).toBeVisible();
  const name = (await stackButton.getAttribute('aria-label')) ?? '';
  expect(name).not.toBe('');
  await expect(stackButton).toContainText(name);
  await stackButton.hover();
  await expect(page.getByTestId('desktop-bar-tip-session:s2')).toContainText(name);
  // Moving off the button closes the tooltip; a mouse that moves in steps lets Radix see it leave.
  await page.mouse.move(640, 40, { steps: 10 });
  await expect(page.getByTestId('desktop-bar-tip-session:s2')).toHaveCount(0);

  // Home is the desktop's own panel: the house sets the windows aside to show it, and brings them back.
  const home = page.getByTestId('desktop-home');
  await home.click();
  await expect(home).toHaveAttribute('aria-pressed', 'true');
  await expect(second).toBeHidden();
  await expect(page.getByTestId('desktop-home-panel').getByTestId('home-page')).toBeVisible();
  // On the desktop Home needs no heading of its own.
  await expect(page.getByTestId('desktop-home-panel').getByRole('heading', { name: 'Home' })).toHaveCount(0);
  await home.click();
  await expect(home).toHaveAttribute('aria-pressed', 'false');
  await expect(second.getByTestId('composer-input')).toBeVisible();

  // As in Elegant, the quiet composer's gear opens the session's settings beside the conversation.
  await second.getByTestId('session-settings-open').click();
  await expect(second.getByTestId('session-settings-sheet')).toBeVisible();
  await second.getByTestId('session-settings-open').click();
  await expect(second.getByTestId('session-settings-sheet')).toHaveCount(0);

  // Tool calls fold into Elegant's "View activity" row, whose list docks on the window's right.
  const s2 = cockpit.sessions[1]!;
  s2.emit({ type: 'agent_start' });
  for (const id of ['call-a', 'call-b']) {
    s2.emit({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command: `echo ${id}` } });
    s2.emit({
      type: 'tool_execution_end',
      toolCallId: id,
      result: { content: [{ type: 'text', text: id }] },
      isError: false,
    });
  }
  s2.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Both commands ran.' } });
  // A running session's bar button carries a turning ring until the agent settles.
  await expect(page.getByTestId('desktop-bar-running-session:s2')).toBeVisible();
  const activityRow = second.getByTestId('activity-row');
  // The row reads its summary; "View activity" is its accessible name.
  await expect(activityRow).toContainText('2 tools');
  await expect(second.getByTestId('entry-assistant')).toContainText('Both commands ran.');
  await activityRow.getByRole('button', { name: /View activity/ }).click();
  await expect(second.getByTestId('response-activity-sheet')).toHaveAttribute('data-open', 'true');
  await second.getByRole('button', { name: 'Close activity' }).click();
  await expect(second.getByTestId('response-activity-sheet')).toHaveAttribute('data-open', 'false');
  // The fixture streams frames without committing entries, so the run is checked before it settles.
  s2.emit({ type: 'agent_settled' });
  await expect(page.getByTestId('desktop-bar-running-session:s2')).toHaveCount(0);

  // The rail's tabs live in the bar: Activity hides and comes back, and another tab takes the column.
  await page.getByTestId('desktop-face-activity').click();
  await expect(page.getByTestId('desktop-widgets')).toHaveCount(0);
  await page.getByTestId('desktop-face-activity').click();
  await expect(page.getByTestId('desktop-widgets')).toBeVisible();
  // Icon-only bar buttons name themselves in a tooltip.
  await page.getByTestId('desktop-face-context').hover();
  await expect(page.getByRole('tooltip')).toContainText('Context');
  await page.getByTestId('desktop-face-context').click();
  await expect(page.getByTestId('desktop-rail-context')).toBeVisible();
  await expect(page.getByTestId('desktop-widgets')).toHaveCount(0);
  await page.getByTestId('desktop-face-activity').click();
  await expect(page.getByTestId('desktop-widgets')).toBeVisible();

  // Detailed widgets can fold to one line and the column scrolls.
  const widgets = page.getByTestId('desktop-widgets');
  await expect(widgets).toHaveCSS('overflow-y', 'auto');
  // The column's scrolling edge stops short of the bar, as a window's bottom edge does.
  const column = await widgets.boundingBox();
  const bar = await page.locator('footer').last().boundingBox();
  if (column === null || bar === null) throw new Error('The widget column or the bar is not laid out');
  expect(bar.y - (column.y + column.height)).toBeGreaterThanOrEqual(6);
  // A folded widget whose package renders detail never claims to be idle; its detail may hold work.
  const detailedCards = await widgets.locator('section:has([data-testid^="desktop-widget-toggle-"])').all();
  expect(detailedCards.length).toBeGreaterThan(0);
  for (const card of detailedCards) {
    const fold = card.locator('[data-testid^="desktop-widget-toggle-"]');
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await fold.click();
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(card.getByText('Idle', { exact: true })).toHaveCount(0);
  }
  const toggle = widgets.locator('[data-testid^="desktop-widget-toggle-"]').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test.describe('Desktop session removal', () => {
  test.use({ sessionCount: 3 });

  test('remote removal focuses an open window, then goes Home without opening an off-bar session', async ({
    page,
    cockpit,
  }) => {
    await page.goto(`${cockpit.url}/settings/appearance`);
    await page.getByTestId('appearance-tab-template').click();
    await page.getByTestId(`template-${DESKTOP}`).click();
    await expect(page.locator('[data-template]')).toHaveAttribute('data-template', DESKTOP);

    // Leave s1, the first rail entry, unopened. Open s2 and then focus s3.
    await page.goto(`${cockpit.url}/session/s2`);
    await expect(page.getByTestId('desktop-window-session:s2')).toBeVisible();
    await page.getByTestId('desktop-po-button').click();
    await page.getByTestId('desktop-menu-session-s3').click();
    await expect(page.getByTestId('desktop-window-session:s3').getByTestId('composer-input')).toBeVisible();

    // Closing from outside this browser exercises the pushed removal, not a local window action.
    await cockpit.sessions[2]!.close();
    await expect(page).toHaveURL(/\/session\/s2$/);
    await expect(page.getByTestId('desktop-window-session:s2').getByTestId('composer-input')).toBeVisible();
    await expect(page.getByTestId('desktop-window-session:s3')).toHaveCount(0);
    await expect(page.getByTestId('desktop-window-session:s1')).toHaveCount(0);

    await cockpit.sessions[1]!.close();
    await expect(page).toHaveURL(`${cockpit.url}/`);
    await expect(page.locator('[data-testid^="desktop-window-session:"]')).toHaveCount(0);
    await expect(page.getByTestId('desktop-home-panel').getByTestId('home-page')).toBeVisible();
  });
});
