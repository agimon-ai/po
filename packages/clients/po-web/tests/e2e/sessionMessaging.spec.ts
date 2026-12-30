import { expect, test } from '../support/cockpit';

test.use({ sessionCount: 2 });

test('@ suggests another session, and the sent chip opens it', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  const input = page.getByTestId('composer-input');
  await input.fill('ask @session:session');
  // The row leads with the name; picking it inserts the readable token.
  await expect(page.getByTestId('composer-completion-item-0')).toContainText('session-2');
  await input.press('Enter');
  await expect(input).toHaveValue('ask @session:session-2 ');

  await page.getByTestId('composer-send').click();
  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('ask @session:session-2');

  const chip = page.getByTestId('entry-user').getByTestId('session-mention');
  await expect(chip).toHaveText('session-2');
  await chip.click();
  await expect(page).toHaveURL(/\/session\/s2$/);
});

test('Send to session steers the draft into the other session, attributed to the person', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('composer-input').fill('rebase first');
  await page.getByTestId('composer-attach').click();
  await page.getByTestId('composer-menu-send-to-session').click();

  const dialog = page.getByTestId('send-to-session-dialog');
  await expect(dialog).toBeVisible();
  // The draft moves into the dialog, so the composer does not send it twice.
  await expect(page.getByTestId('send-to-session-text')).toHaveValue('rebase first');
  await dialog.getByText('session-2', { exact: true }).click();
  await page.getByTestId('send-to-session-send').click();

  const sent = await cockpit.sessions[1].waitForCommand('steer');
  expect(sent.message).toMatchObject({
    customType: 'po-input',
    content: 'rebase first',
    details: { sender: { kind: 'human', name: 'From you, via session-1' } },
  });
  await expect(dialog).toBeHidden();
});
