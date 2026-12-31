import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '../support/cockpit';

test.use({ assets: 'synced' });

const writtenTimelines = new Set<string>();

test.afterEach(() => {
  for (const timelinePath of writtenTimelines) fs.rmSync(timelinePath, { force: true });
  writtenTimelines.clear();
});

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function writeChangedFiles(cwd: string, agentDir: string): void {
  const relPaths = [
    'src/Newest.ts',
    'src/Second.ts',
    'docs/Third.md',
    'src/Fourth.ts',
    'src/Fifth.ts',
    'src/HiddenTarget.ts',
  ];
  const events: Array<Record<string, unknown>> = [];

  relPaths.forEach((relPath, index) => {
    const filePath = path.join(cwd, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `content for ${relPath}\n`);
    events.push({
      version: 2,
      path: filePath,
      tool: index === 5 ? 'bash' : 'edit',
      at: 100 - index,
      origin: index === 5 ? 'scan' : 'tool',
      ...(index === 5 ? { verified: true } : { before: 'before', after: 'after' }),
    });
  });

  const hiddenPath = path.join(cwd, 'src/HiddenTarget.ts');
  events.push({ version: 2, path: hiddenPath, tool: 'write', at: 1, origin: 'scan', verified: true });

  // One location, whether or not the fixture happens to be a git repository,
  // which is the whole point of FileEditPaths no longer asking git.
  const timelineDir = path.join(agentDir, 'po-file-edit');
  fs.mkdirSync(timelineDir, { recursive: true });
  const timelinePath = path.join(timelineDir, `${hash(fs.realpathSync(cwd))}-${hash('s1')}.jsonl`);
  fs.writeFileSync(timelinePath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  writtenTimelines.add(timelinePath);
}

test('a message opens the files this session changed, and leaves other code alone', async ({ page, cockpit }) => {
  writeChangedFiles(cockpit.session.cwd, cockpit.agentDir);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit({
    type: 'extension_ui_request',
    id: 'files-status',
    method: 'setStatus',
    statusKey: 'po-file-edit-files',
    statusText: '6 files',
  });
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: 'Changed `src/Newest.ts` at `src/Newest.ts:12`; left `flex gap-3` and `src/Untouched.ts` alone.',
    },
  });

  const links = page.getByTestId('markdown-file-link');
  await expect(links).toHaveCount(2);
  await expect(page.getByTestId('activity-files')).toHaveCount(0);
  await expect(page.getByTestId('activity-file-edits')).toHaveCount(0);
  await expect(links.nth(1)).toHaveText('src/Newest.ts:12');
  // A class name and a file this session never changed stay plain code.
  await expect(page.getByTestId('entry-assistant').locator('code:not([data-testid="markdown-file-link"])')).toHaveText([
    'flex gap-3',
    'src/Untouched.ts',
  ]);

  const opened = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/plugins/author/file') && url.searchParams.get('path') === 'src/Newest.ts';
  });
  await links.first().click();
  expect((await opened).ok()).toBe(true);
  await expect(page.getByTestId('author-document')).toBeVisible();
  await expect(page.getByTestId('author-document').locator('header')).toContainText('Newest.ts');
});
