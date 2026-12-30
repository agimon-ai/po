import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { Page } from '@playwright/test';

import { type CockpitFixture, expect, test } from '../support/cockpit';

// Advanced keeps tool calls inline as cards; Elegant, the default, folds them into "View activity".
test.use({ assets: 'synced', sessionCount: 2, template: 'po-template-advanced' });

async function pngBytes(page: Page): Promise<Buffer> {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'seagreen';
    context.fillRect(0, 0, 320, 240);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  return Buffer.from(data, 'base64');
}

function save(
  cockpit: CockpitFixture,
  id: string,
  data: Buffer,
  order: number,
  sessionId = cockpit.session.id,
): string {
  const directory = path.join(
    poHomeDirectory(path.dirname(cockpit.teamTemp), process.env, path),
    'generated_images',
    sessionId,
  );
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${id}.png`);
  fs.writeFileSync(file, data);
  const time = new Date(Date.UTC(2026, 0, 1, 0, 0, order));
  fs.utimesSync(file, time, time);
  return file;
}

function transcriptImage(cockpit: CockpitFixture, callId: string, data: Buffer): void {
  cockpit.session.emit({
    type: 'tool_execution_start',
    toolName: 'imagegen',
    toolCallId: callId,
    args: { prompt: 'A calm landscape' },
  });
  cockpit.session.emit({
    type: 'tool_execution_end',
    toolCallId: callId,
    result: {
      content: [{ type: 'image', data: data.toString('base64'), mimeType: 'image/png' }],
      details: { savedPath: '/do-not-trust-this-path.png' },
    },
    isError: false,
  });
}

test('opens a saved image from the transcript and releases it when the session changes', async ({ page, cockpit }) => {
  await page.addInitScript(() => {
    const revokedImageUrls: string[] = [];
    Object.assign(window, { revokedImageUrls });
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      revokedImageUrls.push(url);
      revoke(url);
    };
  });
  const bytes = await pngBytes(page);
  save(cockpit, 'image-1', bytes, 1);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  // Images live in the Artifacts tab now, not in an Activity card.
  await expect(page.getByTestId('session-images-activity')).toHaveCount(0);
  transcriptImage(cockpit, 'image-1', bytes);
  await page.getByTestId('tool-result-imagegen').getByRole('button').first().click();
  const viewer = page.getByTestId('author-document');
  await expect(viewer.locator('img')).toBeVisible();
  const viewerUrl = await viewer.locator('img').getAttribute('src');
  expect(viewerUrl).toMatch(/^blob:/);
  await expect(viewer.getByTestId('author-read-only')).toBeVisible();
  await expect(page.getByTestId('dock-tab-authoring')).toBeVisible();
  // In this fixture waitForAttach starts the native API activities. Start them
  // before focus, matching an already-running second session in the real host.
  const secondAttached = cockpit.sessions[1]!.waitForAttach();
  await page.getByTestId(`session-open-${cockpit.sessions[1]!.id}`).click();
  await secondAttached;
  await expect
    .poll(() =>
      page.evaluate(
        (url) => (window as unknown as { revokedImageUrls: string[] }).revokedImageUrls.includes(url!),
        viewerUrl,
      ),
    )
    .toBe(true);
});

test('opens a transcript image by keyboard and submits immutable author feedback', async ({
  page,
  cockpit,
}, testInfo) => {
  const bytes = await pngBytes(page);
  const file = save(cockpit, 'transcript-image', bytes, 1);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const promotedName = `image-${digest.slice(0, 12)}.png`;
  const promotedPath = `artifact:generated-images/${promotedName}`;
  const promotedFile = path.join(
    cockpit.agentDir,
    'po-artifacts',
    cockpit.session.id,
    'generated-images',
    promotedName,
  );
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  transcriptImage(cockpit, 'transcript-image', bytes);
  const imageButton = page.getByTestId('tool-result-imagegen').getByRole('button').first();
  await imageButton.focus();
  await imageButton.press('Enter');
  const canvas = page.getByTestId('author-document');
  await expect(canvas).toBeVisible();
  await expect(canvas.locator('img')).toBeVisible();
  await expect(canvas.getByTestId('author-read-only')).toBeVisible();
  await page.getByTestId('dock-tab-authoring').click();
  const panel = page.getByTestId('author-panel');
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();
  await canvas
    .locator('img')
    .first()
    .click({ position: { x: 100, y: 80 } });
  await panel.getByRole('textbox', { name: 'Annotation comment' }).fill('Make this area warmer');
  await panel.getByRole('button', { name: 'Add annotation', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('author-image-feedback.png') });
  await panel.getByRole('button', { name: 'Submit 1 annotation', exact: true }).click();
  const prompt = await cockpit.session.waitForCommand('enqueue_automatic');
  expect(prompt.message).toContain(promotedPath);
  expect(prompt.message).toContain(digest);
  expect(prompt.message).toContain('Make this area warmer');
  expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(digest);
  expect(createHash('sha256').update(fs.readFileSync(promotedFile)).digest('hex')).toBe(digest);
  await expect(panel).toBeVisible();
});

test('keeps inline-only save failures viewable without fabricating author provenance', async ({ page, cockpit }) => {
  const bytes = await pngBytes(page);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  transcriptImage(cockpit, 'unsaved-image', bytes);
  await page.getByTestId('tool-result-imagegen').getByRole('button').first().click();
  await expect(page).toHaveURL(/\/image-gen-inline-inline-unsaved-image$/);
  const viewer = page.getByTestId('session-image-viewer');
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('img')).toBeVisible();
  await expect(page.getByTestId('author-image-feedback')).toHaveCount(0);
});
