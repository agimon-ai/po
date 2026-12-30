// Run from the repository root with Journey story previews in .tmp/design/outback/candidate.
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { after, test } from 'node:test';

const require = createRequire(resolve('packages/clients/po-web/package.json'));
const { chromium, expect } = require('@playwright/test');
const browser = await chromium.launch();
after(() => browser.close());
const mira = 'Mira · Design review';
const tuck = 'Tuck · Build';
const approval = 'Allow Build to save the camp preview?';

function journey(name, story, exercise) {
  for (const width of [390, 1440]) {
    void test(width + ' ' + name, async (t) => {
      const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: true });
      t.after(() => page.close());
      page.setDefaultTimeout(15_000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/*', (route) => {
        const { origin, pathname } = new URL(route.request().url());
        if (origin === 'https://outback.invalid') {
          if (pathname === '/' + story + '.html')
            return route.fulfill({ path: resolve('.tmp/design/outback/candidate', story + '.html') });
          if (/^[/]po-avatars[/](po|mira|tuck|moth|pip)-face[.]svg$/.test(pathname))
            return route.fulfill({ path: resolve('packages/clients/po-web/src/web/public' + pathname) });
        }
        return route.abort();
      });
      await page.goto('https://outback.invalid/' + story + '.html');
      const button = (name, root = page) => root.getByRole('button', { name, exact: true });
      const press = (locator) => (width === 390 ? locator.tap() : locator.click());
      const act = (name, root) => press(button(name, root));
      const dock = (name) => act(name, page.getByRole('navigation'));
      const dialog = (name) => page.getByRole('dialog', { name, exact: true });
      const sheet = (name) => expect(dialog(name)).toBeVisible();
      const escape = () => page.keyboard.press('Escape');
      const text = (name) => expect(page.getByText(name, { exact: true })).toBeVisible();
      const field = page.getByRole('textbox', { name: /^Message / });
      const chat = async (name, draft = '') => {
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.locator('strong[aria-live]')).toHaveText(name);
        await expect(field).toHaveAccessibleName('Message ' + name);
        await expect(field).toHaveValue(draft);
        await expect(field).toBeEnabled();
      };
      const camp = async (actor = mira) => {
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(field).toHaveCount(0);
        await expect(button(actor)).toBeVisible();
      };
      await exercise({ page, button, act, dock, dialog, sheet, escape, text, field, chat, camp });
      assert.deepEqual(errors, []);
    });
  }
}

journey('01 Enter safely', 'Appearance', async ({ page, button, act, text, escape, camp }) => {
  const check = page.getByLabel('Compatibility');
  await check.selectOption('Checking');
  await page.getByLabel('Layout').selectOption('Outback');
  await expect(button('Set as default')).toBeDisabled();
  await check.selectOption('Ready');
  await act('Set as default');
  await text('Outback saved: Outback. Launch checked: Outback.');
  await act('Undo');
  await text('Saved: Inherit from Office Mac (Outback)');
  await escape();
  await camp();
});

journey('02 Cannot enter', 'Appearance', async ({ page, button, act, text, escape, camp }) => {
  await page.getByLabel('Layout').selectOption('Outback');
  await page.getByLabel('Compatibility').selectOption('Unavailable');
  await expect(button('Set as default')).toBeDisabled();
  await act('Retry');
  await expect(button('Set as default')).toBeEnabled();
  await text('Saved: Inherit from Office Mac (Outback)');
  await escape();
  await camp();
});

journey('03 Find work: Home, event and host metrics', 'Play', async ({ dock, act, text, escape, sheet, chat }) => {
  await dock('Home');
  await text('Today');
  await act('Calendar');
  await text('All hosts · Today');
  await act('14:00 · Camp review');
  await sheet('Camp review');
  await escape();
  await sheet('Calendar');
  await escape();
  await sheet('Home');
  await act('Office Mac · Settings');
  await act('Metrics');
  await text('Office Mac · Today');
  await escape();
  await sheet('Settings');
  await escape();
  await sheet('Home');
  await escape();
  await chat(tuck, 'Check the build');
});

journey('03 Today opens the selected chat', 'Camp', async ({ dock, act, chat, escape, camp }) => {
  await dock('Home');
  await act('Tuck · Build · Running');
  await chat(tuck);
  await escape();
  await camp();
});

journey('04 Resume', 'Camp', async ({ page, act, dock, text, chat, camp }) => {
  await dock('Sessions');
  const search = page.getByLabel('Search sessions');
  await search.fill('unknown');
  await text('No matching sessions.');
  await search.fill('Mira');
  await act(/^Mira · Design review.*Recent/);
  await chat(mira);
  await act('Close conversation');
  await camp();
});

for (const source of ['Sessions', 'Workspace monitor']) {
  journey('04 Queue via ' + source, 'Camp', async ({ page, dock, act, button, sheet, escape, camp }) => {
    if (source === 'Sessions') {
      await dock('Home');
      await act('Sessions', page.getByRole('dialog', { name: 'Home' }));
      await act('Running');
    } else await dock('Activity');
    await sheet(source);
    const search = page.getByLabel('Search sessions');
    await search.fill('Build');
    if (source === 'Workspace monitor') await act('Pin');
    await act('Queue for Build');
    await sheet('Session queue');
    await escape();
    await sheet(source);
    await expect(search).toHaveValue('Build');
    await expect(button('Queue for Build')).toBeFocused();
    await expect(button(source === 'Sessions' ? 'Running' : 'Unpin')).toHaveAttribute('aria-pressed', 'true');
    await escape();
    if (source === 'Sessions') {
      await sheet('Home');
      await escape();
    }
    await camp();
  });
}

journey('05 Create or cancel', 'Sessions', async ({ page, act, dock, dialog, escape, chat, camp }) => {
  await act('New session', dialog('Sessions'));
  await escape();
  await act('New session', dialog('Sessions'));
  await act('Mira');
  await page.getByLabel('Session name (optional)').fill('Trail');
  await act('Create session');
  await chat('Mira · Trail');
  await dock('Sessions');
  const rows = dialog('Sessions').getByRole('button', { name: /·.*(Recent|Running|Export failed)/ });
  await expect(rows).toHaveCount(6);
  await expect(rows.first()).toHaveAccessibleName(/^Mira · Trail/);
  await escape();
  await act('Close conversation');
  await camp(mira + ' · mira');
});

journey('06 Talk: Actions, attachment and send', 'Camp', async ({ page, act, chat, field, escape, sheet, button }) => {
  await act(mira);
  await chat(mira);
  await field.fill('Check');
  await act('Actions');
  await act('Voice');
  await expect(button('Voice unavailable')).toBeDisabled();
  await escape();
  await sheet('Actions');
  await act('Attach');
  await act('Attach Camp.png');
  await act('Expand');
  await escape();
  await chat(mira, 'Check');
  await act('Send');
  await expect(page.getByRole('log')).toContainText('Check · Camp.png');
  await chat(mira);
  await expect(button('Stop')).toBeVisible();
});

journey('07 Inspect: Tools returns', 'Play', async ({ page, act, dock, dialog, sheet, button, escape, chat }) => {
  await dock('Activity');
  await act('Tools', dialog('Activity'));
  for (const group of ['Git', 'Document', 'Image', 'Author']) {
    await act(group);
    await sheet(group === 'Git' ? 'Worktrees' : group);
    if (group === 'Git') await page.goBack();
    else await escape();
    await sheet('Tools');
    await expect(button(group)).toBeFocused();
  }
  await escape();
  await sheet('Activity');
  await escape();
  await chat(tuck, 'Check the build');
  await expect(button('Stop')).toBeVisible();
});

journey('07 Child conversation returns to parent draft', 'Stream', async ({ act, field, chat }) => {
  await field.fill('Parent draft');
  await act('Tools');
  await act('Child conversation · ' + tuck);
  await chat(tuck);
  await act('Return to ' + mira);
  await chat(mira, 'Parent draft');
});

journey('07 Direct tab returns to chat', 'Worktrees', async ({ sheet, escape, chat }) => {
  await sheet('Worktrees');
  await escape();
  await chat(mira);
});

journey('07 Removed Git group returns to chat', 'Play', async ({ page, act, escape, chat }) => {
  await act('Tools');
  await act('Git');
  await page.getByText('Tool availability').click();
  await act('Remove Git group');
  await escape();
  await chat(tuck, 'Check the build');
});

journey('08 Track: Tasks and Calendar', 'Play', async ({ act, dock, dialog, text, sheet, escape, chat }) => {
  await dock('Activity');
  await act('Tools', dialog('Activity'));
  await act('Tasks');
  await text('Review the preview · In progress');
  await escape();
  await sheet('Tools');
  await act('Calendar');
  await sheet('Calendar');
  await text('Today · 14:00 to 14:30 · Session review');
  await expect(dialog('Calendar').getByText(tuck, { exact: true })).toBeVisible();
  await escape();
  await sheet('Tools');
  await escape();
  await sheet('Activity');
  await escape();
  await chat(tuck, 'Check the build');
});

journey('09 Decide: inspect B, close without deciding', 'Home', async ({ act, button, text, sheet, escape, camp }) => {
  const office = /Office Mac.*2 approvals · 1 question/;
  await act(office);
  await act('Build · ' + approval);
  await sheet('Review request');
  await text('Office Mac / Outback / Build · Revision 3');
  await text('previews/camp.png');
  await expect(button('Allow')).toBeDisabled();
  await act('Inspect preview');
  await text('Proposed preview · Revision 3');
  await expect(button('Allow')).toBeEnabled();
  await act('Close');
  await sheet('Requests');
  await expect(button('Build · ' + approval)).toBeFocused();
  await escape();
  await expect(button(office)).toBeFocused();
  await escape();
  await camp();
});

journey('10 Comfort: cancel a preview', 'PreferencesOverChat', async ({ page, act, escape, chat }) => {
  await act('Preferences');
  const day = page.getByLabel('Daylight');
  const motion = page.getByLabel('Reduced motion');
  const opacity = page.getByRole('slider');
  await day.check();
  await day.uncheck();
  await motion.check();
  await opacity.press('End');
  await expect(opacity).toHaveValue('100');
  await act('Cancel');
  await act('Preferences');
  await expect(day).not.toBeChecked();
  await expect(motion).not.toBeChecked();
  await expect(opacity).toHaveValue('85');
  await escape();
  await escape();
  await chat('Po · Camp notes', 'Review later');
});

journey(
  '11 One hand: orient, review and resume',
  'Camp',
  async ({ act, dock, chat, field, text, sheet, escape, button }) => {
    await act('Pan right');
    await act('Camera options');
    await act('Focus');
    await act(tuck);
    await chat(tuck);
    await field.fill('Later');
    await dock('Activity');
    await act('Queue');
    await sheet('Session queue');
    await text(approval);
    await act('Review');
    await sheet('Review request');
    await escape();
    await sheet('Session queue');
    await expect(button('Review')).toBeFocused();
    await escape();
    await sheet('Activity');
    await escape();
    await chat(tuck, 'Later');
    await expect(button('Stop')).toBeVisible();
  },
);

journey('12 Recover: graphics and reconnect', 'Recovery', async ({ page, act, dock, text, sheet, escape, chat }) => {
  await chat(mira, 'Review later');
  await act('Appearance');
  await sheet('Settings');
  await escape();
  await act('Tools');
  await sheet('Tools');
  await escape();
  await act('Retry');
  await expect(page.locator('canvas').first()).toBeVisible();
  await chat(mira, 'Review later');
  await dock('Home');
  await page.getByText('Preview conditions').click();
  await page.getByLabel('Access').selectOption('Offline');
  await expect(page.getByRole('dialog')).toContainText('Data may be stale.');
  await page.getByLabel('Host update').selectOption('Build resolved elsewhere');
  await act('Reconnect');
  await text('Reconnected: requests refreshed. Build resolved elsewhere. No actions replayed.');
  await act(/Office Mac.*1 approval · 1 question/);
  await expect(page.getByRole('button', { name: 'Build · ' + approval })).toHaveCount(0);
  await escape();
  await text('Today');
  await escape();
  await chat(mira, 'Review later');
});
