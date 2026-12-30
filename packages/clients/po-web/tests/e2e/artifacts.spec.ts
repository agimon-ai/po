import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '../support/cockpit';

test.use({ assets: 'synced' });

function writeArtifact(root: string, relativePath: string, content: string, modifiedAt: number): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  fs.utimesSync(target, modifiedAt, modifiedAt);
}

test('the Artifacts tab lists every file, marks new ones, and opens them in Author', async ({ page, cockpit }) => {
  const root = path.join(cockpit.agentDir, 'po-artifacts', cockpit.session.id);
  writeArtifact(root, 'notes/report.md', '# Session report\nA durable deliverable.', 400);
  writeArtifact(root, 'other/report.md', '# Other report\nA different deliverable.', 300);
  writeArtifact(root, 'data.txt', 'artifact data', 200);
  writeArtifact(root, 'older.md', '# Older artifact', 100);
  // A different session's files never belong in this session's list.
  writeArtifact(path.join(cockpit.agentDir, 'po-artifacts', 'another-session'), 'private.md', '# Private', 500);

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('activity-artifacts')).toHaveCount(0);
  await page.getByTestId('dock-tab-artifacts').click();
  await page.getByRole('button', { name: /switch artifact source/ }).click();
  await page.getByRole('menuitemradio', { name: /^Files/ }).click();
  const face = page.getByTestId('file-browser');
  const rows = face.locator('button[data-file-path]');
  await expect(face.getByRole('button', { name: 'Tree view' })).toHaveAttribute('aria-pressed', 'true');
  // Folders start closed; files already there when the session loads read as seen.
  await expect(rows).toHaveCount(2);
  await expect(face.locator('[data-status="new"]')).toHaveCount(0);
  const search = page.getByRole('textbox', { name: 'Search all artifacts' });
  await search.fill('report');
  await expect(rows).toHaveCount(2);
  await expect(face.locator('[data-file-path="private.md"]')).toHaveCount(0);
  await face.locator('button[data-file-path="notes/report.md"]').click();
  const document = page.getByTestId('author-document');
  await expect(document.getByRole('heading', { name: 'Session report' })).toBeVisible();
  await expect(page.getByTestId('artifact-preview')).toHaveCount(0);
  // Opening a file never moves the rail.
  await expect(page.getByTestId('dock-tab-artifacts')).toHaveAttribute('data-active', 'true');

  writeArtifact(root, 'older.md', '# Updated artifact', 600);
  // The fixture has no live assistant to publish the post-tool inventory.
  cockpit.publishSessionEvent('artifacts', cockpit.session.id, {
    items: ['older.md', 'notes/report.md', 'other/report.md', 'data.txt'].map((relative) => {
      const stat = fs.statSync(path.join(root, relative));
      return { path: relative, name: path.basename(relative), size: stat.size, modifiedAt: stat.mtimeMs };
    }),
  });
  await search.fill('');
  const updated = face.locator('button[data-file-path="older.md"]');
  await expect(updated).toHaveAttribute('data-status', 'new', { timeout: 10_000 });
  fs.unlinkSync(path.join(root, 'other/report.md'));

  await page.reload();
  // The rail reopens on the tab the person chose.
  await expect(page.getByTestId('dock-tab-artifacts')).toHaveAttribute('data-active', 'true');
  await expect(updated).toHaveAttribute('data-status', 'new');
  await updated.click();
  await expect(document.getByRole('heading', { name: 'Updated artifact' })).toBeVisible();
  await expect(updated).toHaveAttribute('data-status', 'viewed');
});

test('opens a labelled Markdown artifact chip in the session tab', async ({ page, cockpit }) => {
  const root = path.join(cockpit.agentDir, 'po-artifacts', cockpit.session.id);
  writeArtifact(root, 'notes/run report.md', '# Session report\nA durable deliverable.', 400);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: 'Read [Acceptance evidence](@artifact:notes/run%20report.md).',
    },
  });
  cockpit.session.emit({ type: 'agent_settled' });

  const chip = page.getByRole('button', { name: 'Acceptance evidence', exact: true });
  await expect(chip).toHaveAttribute('title', '@artifact:notes/run report.md');
  await chip.click();
  await expect(
    page.getByRole('navigation', { name: 'Conversation views' }).getByRole('link', { name: 'run report.md' }),
  ).toBeVisible();
  const report = page.getByRole('main').getByRole('heading', { name: 'Session report', exact: true });
  await expect(report).toBeVisible();
  await page.getByTestId('tab-conversation').click();
  await chip.press('Enter');
  await expect(report).toBeVisible();
});
test('the Artifacts tab shows an empty current-session list', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('dock-tab-artifacts').click();
  await page.getByRole('button', { name: /switch artifact source/ }).click();
  await page.getByRole('menuitemradio', { name: /^Files/ }).click();
  await expect(page.getByTestId('file-browser')).toContainText('Nothing here yet');
  await expect(page.getByTestId('file-browser').locator('button[data-file-path]')).toHaveCount(0);
});

test('image thumbnails load in Preview and skip files above the size cap', async ({ page, cockpit }) => {
  const root = path.join(cockpit.agentDir, 'po-artifacts', cockpit.session.id);
  fs.mkdirSync(root, { recursive: true });
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(root, 'preview.png'), image);
  fs.writeFileSync(path.join(root, 'oversize.png'), image);
  fs.truncateSync(path.join(root, 'oversize.png'), 5 * 1024 * 1024 + 1);
  let oversizedReads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).searchParams.get('path') === 'oversize.png') oversizedReads++;
  });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('dock-tab-artifacts').click();
  await page.getByRole('button', { name: /switch artifact source/ }).click();
  await page.getByRole('menuitemradio', { name: /^Files/ }).click();
  const browser = page.getByTestId('file-browser');
  await expect(browser.locator('img')).toHaveCount(0);
  await browser.getByRole('button', { name: 'Preview view' }).click();
  const thumbnail = browser.locator('button[data-file-path="preview.png"] img');
  await expect(thumbnail).toHaveAttribute('src', /^blob:/u);
  await expect(thumbnail).toBeVisible();
  await expect(browser.locator('button[data-file-path="oversize.png"] img')).toHaveCount(0);
  expect(oversizedReads).toBe(0);
});

test('large artifact videos play in the Author document canvas', async ({ page, cockpit }) => {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
    const chunks: Blob[] = [];
    const stopped = new Promise<Blob>((resolve) => {
      recorder.ondataavailable = (event) => chunks.push(event.data);
      recorder.onstop = () => resolve(new Blob(chunks));
    });
    recorder.start();
    const timer = setInterval(() => canvas.getContext('2d')!.fillRect(0, 0, 16, 16), 50);
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      recorder.stop();
      return Array.from(new Uint8Array(await (await stopped).arrayBuffer()));
    } finally {
      clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
    }
  });
  const root = path.join(cockpit.agentDir, 'po-artifacts', cockpit.session.id);
  fs.mkdirSync(root, { recursive: true });
  // An EBML Void element pads the WebM past the whole-file cap without changing its playable frames.
  const padding = Buffer.alloc(25 * 1024 * 1024 + 1 - bytes.length);
  padding[0] = 0xec;
  padding.writeUInt32BE(0x10000000 | (padding.length - 5), 1);
  fs.writeFileSync(path.join(root, 'large.webm'), Buffer.concat([Buffer.from(bytes), padding]));

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await page.getByTestId('dock-tab-artifacts').click();
  await page.getByRole('button', { name: /switch artifact source/ }).click();
  await page.getByRole('menuitemradio', { name: /^Files/ }).click();
  await page.getByTestId('file-browser').locator('button[data-file-path="large.webm"]').click();
  const authorDocument = page.getByTestId('author-document');
  const video = authorDocument.locator('video[data-testid="author-media"]');
  await expect(page.getByTestId('artifact-preview')).toHaveCount(0);
  await expect(video).toHaveAttribute('src', /^blob:/u);
  await video.evaluate(async (element: HTMLVideoElement) => {
    element.muted = true;
    await element.play();
  });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
});
