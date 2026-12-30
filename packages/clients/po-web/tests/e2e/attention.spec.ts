import { expect, test, type CockpitFixture } from '../support/cockpit';

async function ask({ session, feedback }: CockpitFixture) {
  const args = {
    questions: [
      {
        header: 'Checks',
        question: 'Which checks?',
        multiSelect: true,
        options: [
          { label: 'Unit', description: 'Fast' },
          { label: 'Browser', description: 'Interactive' },
        ],
      },
    ],
  };
  const toolCallId = 'call-checks';
  session.emit({ type: 'agent_start' });
  session.emit({ type: 'tool_execution_start', toolCallId, toolName: 'ask_user_question', args });
  const details = await feedback.ask(session.id, toolCallId, args);
  session.emit({
    type: 'tool_execution_end',
    toolCallId,
    result: { content: [{ type: 'text', text: 'Asked' }], details },
    isError: false,
  });
  // The fixture emits live tool frames without persisting them. Supply the same receipt in the reconnect journal.
  session.replaceEntries([
    {
      type: 'message',
      id: 'call',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: toolCallId, name: 'ask_user_question', arguments: args }],
      },
    },
    {
      type: 'message',
      id: 'receipt',
      parentId: 'call',
      message: {
        role: 'toolResult',
        toolCallId,
        toolName: 'ask_user_question',
        content: [{ type: 'text', text: 'Asked' }],
        details,
        isError: false,
      },
    },
    {
      type: 'message',
      id: 'progress',
      parentId: 'receipt',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Checking the project.\n\n'.repeat(64) }] },
    },
  ]);
  return details.id;
}

async function request({ session, approvals }: CockpitFixture) {
  // A fixture-only name with no implementation. Never ask for an executable operation.
  return approvals.submit({
    sessionId: session.id,
    toolCallId: 'call-fixture',
    requirement: 'human',
    operation: { kind: 'tool', name: 'e2e_noop' },
    input: {},
    description: { title: 'Review test marker', summary: 'Mark a fixture only.', content: 'Local fixture' },
  });
}

for (const template of ['po-template-elegant', 'po-template-desktop']) {
  for (const width of [375, 1040]) {
    test.describe(template + ' ' + String(width), () => {
      const desktop = template === 'po-template-desktop';
      const phone = width === 375;
      test.use({ assets: 'synced', template, viewport: { width, height: 844 }, reducedMotion: 'reduce' });
      test.beforeEach(async ({ page, cockpit }) => {
        if (desktop)
          await page.addInitScript(() => {
            const key = 'po.web.desktop.v1';
            if (!localStorage.getItem(key))
              localStorage.setItem(
                key,
                JSON.stringify({ version: 1, windows: [], z: [], widgets: [], expanded: [], activityHidden: true }),
              );
          });
        else await page.addInitScript(() => localStorage.setItem('po.web.dock', 'closed'));
        await page.goto(cockpit.url);
        if (desktop) {
          await page.getByTestId('desktop-po-button').press('Enter');
          await page.getByTestId('desktop-menu-session-s1').press('Enter');
        } else if (phone) {
          await page.getByText('session-1', { exact: true }).filter({ visible: true }).first().click();
        } else {
          await page.getByTestId('session-open-s1').press('Enter');
        }
        await cockpit.session.waitForAttach();
        await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
        await expect(page.getByTestId('composer-input')).toBeVisible();
      });
      const badge = desktop
        ? phone
          ? 'desktop-rail-waiting'
          : 'desktop-face-badge-activity'
        : 'activity-waiting-badge';
      const toggle = desktop ? (phone ? 'desktop-rail-toggle' : 'desktop-face-activity') : 'mobile-activity-open';
      if (!desktop) {
        test('example handoff confirms replacement without sending', async ({ page, cockpit }) => {
          const portrait = page.getByTestId('elegant-empty').locator('img[src*="po-avatars/"][src$="-body.svg"]');
          await expect(portrait).toBeVisible();
          await expect
            .poll(() => portrait.evaluate((image: HTMLImageElement) => image.naturalWidth))
            .toBeGreaterThan(0);
          await page.screenshot({ path: test.info().outputPath('elegant-' + String(width) + '.png') });
          const input = page.getByTestId('composer-input');
          await input.fill('unsent text');
          const example = page.getByRole('button', { name: 'Plan a weekend by the sea.' });
          await example.press('Enter');
          await page.getByRole('button', { name: 'Keep writing' }).press('Enter');
          await expect(input).toBeFocused();
          await expect(input).toHaveValue('unsent text');
          await example.press('Enter');
          await page.getByRole('button', { name: 'Use example' }).press('Enter');
          await expect(input).toBeFocused();
          await expect(input).toHaveValue('Plan a weekend by the sea.');
          expect(cockpit.session.received.filter((frame) => frame.type === 'prompt')).toEqual([]);
        });
      } else {
        test.describe('two open sessions', () => {
          test.use({ sessionCount: 2 });
          test('only the focused window offers a decision', async ({ page, cockpit }) => {
            const first = page.getByTestId('desktop-window-session:s1');
            const second = page.getByTestId('desktop-window-session:s2');
            await request(cockpit);
            await expect(first.getByTestId('composer-approval')).toBeVisible();
            await page.getByTestId('desktop-po-button').press('Enter');
            await page.getByTestId('desktop-menu-session-s2').press('Enter');
            await expect(second.getByTestId('composer-input')).toBeVisible();
            // A covered phone window is suspended: its hidden DOM preserves the scroll position.
            if (phone) {
              await expect(first.getByTestId('composer-input')).toBeHidden();
              await expect(first.getByTestId('composer-approval')).toBeHidden();
              await expect(second.getByTestId('composer-approval')).toHaveCount(0);
            } else {
              await expect(first.getByTestId('composer-input')).toHaveCount(0);
              await expect(page.getByTestId('composer-approval')).toHaveCount(0);
            }
            await page.getByTestId('desktop-bar-session:s1').press('Enter');
            await expect(first.getByTestId('composer-approval')).toBeVisible();
            await expect(second.getByTestId('composer-approval')).toHaveCount(0);
          });
        });
      }
      test('inline answer survives reconnect and Activity return', async ({ page, cockpit }) => {
        const id = await ask(cockpit);
        const inline = page.locator('[data-feedback-id="' + id + '"]');
        const form = inline.getByTestId('questionnaire');
        const first = form.getByTestId('questionnaire-option-0');
        await expect(first).toBeVisible();
        await first.press('Tab');
        await expect(form.getByTestId('questionnaire-option-1')).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(first).toBeFocused();
        await page.keyboard.press('ArrowDown');
        const second = form.getByTestId('questionnaire-option-1');
        await expect(second).toBeFocused();
        await page.keyboard.press('Space');
        await expect(second).toHaveAttribute('data-chosen', 'true');
        await form.getByTestId('questionnaire-notes').fill('nightly');
        cockpit.session.dropClient();
        cockpit.session.emit({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Reconnected marker' },
        });
        await expect(page.getByText('Reconnected marker', { exact: true })).toBeVisible();
        await expect(page.getByTestId(badge)).toBeInViewport();
        await expect(page.getByTestId(badge)).toHaveText('1');
        await page.getByTestId(toggle).press('Enter');
        await page.getByRole('button', { name: 'Return to question' }).press('Enter');
        await expect(form.getByTestId('questionnaire-notes')).toHaveValue('nightly');
        await expect(second).toHaveAttribute('data-chosen', 'true');
        await expect(inline).toBeFocused();
        await form.getByTestId('questionnaire-submit').press('Enter');
        await expect
          .poll(() => cockpit.feedback.cards(cockpit.session.id))
          .not.toContainEqual(expect.objectContaining({ id }));
        await expect(form).toBeHidden();
        await expect(page.getByTestId(badge)).toBeHidden();
      });
      test('timeout defers without deciding, then Activity approves the inert request', async ({ page, cockpit }) => {
        test.setTimeout(50_000);
        await page.bringToFront();
        // Park the pointer off the composer: phone beforeEach opens session-1 via click(), which can leave hover pausing auto-defer.
        await page.mouse.move(0, 0);
        const { id } = await request(cockpit);
        const prompt = page.getByTestId('composer-approval');
        await expect(prompt).toBeVisible();
        await expect(prompt).toBeHidden({ timeout: 20_000 });
        expect(await cockpit.approvals.open(cockpit.session.id)).toContainEqual(
          expect.objectContaining({ id, state: 'pending' }),
        );
        await page.getByTestId(toggle).press('Enter');
        const activity = page.getByTestId('activity-approvals');
        await activity.getByRole('button', { name: 'Approve', exact: true }).press('Enter');
        // This headless test session has no tool executor. Approval does not imply execution.
        await expect
          .poll(() => cockpit.approvals.open(cockpit.session.id))
          .toContainEqual(expect.objectContaining({ id, state: 'approved' }));
        await expect(page.getByTestId(badge)).toBeHidden();
      });
      test('Minimize and Review preserve a pending decision until explicit rejection', async ({ page, cockpit }) => {
        const { id } = await request(cockpit);
        const prompt = page.getByTestId('composer-approval');
        await expect(prompt).toContainText('Review test marker');
        await prompt.getByRole('button', { name: 'Minimize to Activity' }).press('Enter');
        await expect(prompt).toBeHidden();
        const activity = page.getByTestId('activity-approvals');
        if (desktop) await expect(page.getByTestId('desktop-widget-approval')).toBeVisible();
        await activity.getByRole('button', { name: 'Review', exact: true }).press('Enter');
        await expect(prompt).toBeVisible();
        expect(await cockpit.approvals.open(cockpit.session.id)).toContainEqual(
          expect.objectContaining({ id, state: 'pending' }),
        );
        await prompt.getByRole('button', { name: 'Reject', exact: true }).press('Enter');
        await prompt.getByRole('textbox').fill('Do not mark');
        await prompt.getByRole('button', { name: 'Send rejection' }).press('Enter');
        await expect.poll(() => cockpit.approvals.open(cockpit.session.id)).toEqual([]);
        await expect(page.getByTestId(badge)).toBeHidden();
        if (desktop) {
          await page.getByTestId(toggle).press('Enter');
          await expect(page.getByTestId('desktop-widgets')).toBeVisible();
          await expect(page.getByTestId('desktop-widget-approval')).toHaveCount(0);
          expect(await page.evaluate(() => JSON.parse(localStorage.getItem('po.web.desktop.v1')!).widgets)).toEqual([]);
        }
      });
    });
  }
}
