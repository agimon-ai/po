import fs from 'node:fs';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { type CockpitFixture, expect, test } from '../support/cockpit';
import {
  journalEntry,
  publishRunStatuses,
  removeRunsScope,
  setTeamRunsTempRoot,
  writeRunJournal,
  writeRunStatus,
} from '../support/subagentRuns';

test.use({ assets: 'synced' });

const ADVANCED = 'po-template-advanced';
const ELEGANT = 'po-template-elegant';
const DESKTOP = 'po-template-desktop';
const REVIEW_PROMPT =
  'Make the logo larger\n\nReferenced context "review · review.png":\n\nAuthor document: review.png (canvas review)';
/** Set to a directory to keep full-page shots of each template's key Author states for fidelity checks. */
const RUNTIME_SHOTS = process.env.AUTHORING_RUNTIME_SHOTS;

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==';

function openReviewCanvas(cockpit: CockpitFixture): void {
  fs.writeFileSync(path.join(cockpit.session.cwd, 'review.png'), Buffer.from(PNG, 'base64'));
  cockpit.session.emit({
    type: 'tool_execution_start',
    toolCallId: 'author-open',
    toolName: 'open_authoring_file',
    args: { path: 'review.png', alias: 'review' },
  });
  cockpit.session.emit({
    type: 'tool_execution_end',
    toolCallId: 'author-open',
    result: {
      content: [{ type: 'text', text: 'Opened review.png' }],
      details: { path: 'review.png', byteLength: 70, alias: 'review', status: 'opening', reused: false },
    },
    isError: false,
  });
}

test('opens and reopens a named Author canvas with phone-sized feedback controls', async ({ page, cockpit }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  openReviewCanvas(cockpit);

  // The completion opens its temporary tab automatically; the browser still uses the real Author document API.
  const canvas = page.getByTestId('author-document');
  await expect(canvas).toBeVisible();
  await expect(canvas.getByRole('button', { name: 'Zoom in' })).toBeVisible();
  const draw = canvas.getByRole('button', { name: 'Draw' });
  await expect(draw).toBeVisible();
  await draw.click();
  await expect(draw).toHaveAttribute('aria-pressed', 'true');
  // Below sm the top bar keeps only the shown tab; the others sit in its tabs menu.
  await page.getByTestId('mobile-tabs-open').click();
  await page.getByTestId('mobile-tab-conversation').click();
  await expect(canvas).toHaveCount(0);
  await page.getByTestId('mobile-tabs-open').click();
  await page.getByTestId('mobile-tabs-menu').getByText('review · review.png').click();
  await expect(canvas).toBeVisible();
  const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(horizontalOverflow).toBe(false);
});

test('restores the open Author canvas tab after a refresh without taking focus', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  openReviewCanvas(cockpit);
  await expect(page.getByTestId('author-document')).toBeVisible();
  await page.getByTestId('tab-conversation').click();

  await page.reload();
  const authorTab = page.getByTestId('top-bar').getByText('review · review.png');
  await expect(authorTab).toBeVisible();
  await expect(page.getByTestId('author-document')).toHaveCount(0);
  await authorTab.click();
  await expect(page.getByTestId('author-document')).toBeVisible();
});

test('closes the least recently opened Author canvas tab when a new open passes the limit', async ({
  page,
  cockpit,
}) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  const topBar = page.getByTestId('top-bar');
  // AUTHOR_MAX_CANVASES is 32, so the 33rd open evicts the first.
  for (let index = 1; index <= 33; index += 1) {
    const file = `review-${index}.png`;
    fs.writeFileSync(path.join(cockpit.session.cwd, file), Buffer.from(PNG, 'base64'));
    cockpit.session.emit({
      type: 'tool_execution_start',
      toolCallId: `author-open-${index}`,
      toolName: 'open_authoring_file',
      args: { path: file, alias: `r${index}` },
    });
    cockpit.session.emit({
      type: 'tool_execution_end',
      toolCallId: `author-open-${index}`,
      result: {
        content: [{ type: 'text', text: `Opened ${file}` }],
        details: { path: file, byteLength: 70, alias: `r${index}`, status: 'opening', reused: false },
      },
      isError: false,
    });
    await expect(topBar.getByText(`r${index} · ${file}`)).toHaveCount(1);
  }
  await expect(topBar.getByText('r1 · review-1.png')).toHaveCount(0);
  await expect(topBar.getByText('r2 · review-2.png')).toHaveCount(1);
});
test('names the open Author document only in messages typed under its tab', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  openReviewCanvas(cockpit);
  await expect(page.getByTestId('author-document')).toBeVisible();
  await expect(page.getByTestId('author-document')).toBeVisible();

  // The file canvas keeps its prompt in the rail, so the person asks through the cue.
  await expect(page.getByTestId('composer-input')).toHaveCount(0);
  await page.getByTestId('ask-po').click();
  await page.getByTestId('composer-input').fill('Make the logo larger');
  await page.getByTestId('composer-send').click();
  const prompt = await cockpit.session.waitForCommand('prompt');
  expect(prompt.message).toBe(REVIEW_PROMPT);

  await page.getByTestId('tab-conversation').click();
  await page.getByTestId('composer-input').fill('Thanks');
  await page.getByTestId('composer-send').click();
  // The second send may be a prompt or a steer, depending on whether the fake run is still active.
  await expect.poll(() => cockpit.session.received.some((frame) => frame.message === 'Thanks')).toBe(true);
});

test('never switches the rail on its own and keeps the face the person chose', async ({ page, cockpit }) => {
  const sessionId = cockpit.session.id;
  const artifactRoot = path.join(cockpit.agentDir, 'po-artifacts', sessionId);
  fs.mkdirSync(artifactRoot, { recursive: true });
  fs.writeFileSync(path.join(artifactRoot, 'review.png'), Buffer.from(PNG, 'base64'));
  setTeamRunsTempRoot(cockpit.teamTemp, (publishedSessionId, payload) =>
    cockpit.publishSessionEvent('subagent_runs', publishedSessionId, payload),
  );
  removeRunsScope(sessionId);
  const journal = writeRunJournal(sessionId, 'author-dock-agent', [
    journalEntry('author-dock-message', {
      role: 'user',
      content: [{ type: 'text', text: 'Review the Author dock.' }],
    }),
  ]);
  writeRunStatus(sessionId, {
    sessionFile: journal,
    version: 1,
    runId: 'author-dock-agent',
    agent: 'reviewer',
    state: 'running',
    startedAt: Date.now() - 1_000,
    lastUpdate: Date.now(),
    task: 'Review the Author dock.',
    cwd: cockpit.session.cwd,
  });

  try {
    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    publishRunStatuses(sessionId);
    await page.getByTestId('dock-tab-artifacts').click();
    await page.getByRole('button', { name: /switch artifact source/ }).click();
    await page.getByRole('menuitemradio', { name: /^Files/ }).click();
    await page.getByTestId('file-browser').locator('button[data-file-path="review.png"]').click();

    const authorFace = page.getByTestId('dock-tab-authoring');
    const artifactsFace = page.getByTestId('dock-tab-artifacts');
    const activityFace = page.getByTestId('dock-tab-activity');
    const authorTab = page.getByTestId('top-bar').getByText('review.png', { exact: true });
    // The file canvas offers a Conversation face, which only the person ever selects.
    const conversationSelected = page.locator('[data-testid="dock-tab-conversation"][data-active="true"]');
    await expect(page.getByTestId('author-document')).toBeVisible();
    await expect(conversationSelected).toHaveCount(0);
    // Author appears beside the other faces; the rail stays where the person put it.
    await expect(authorFace).toHaveAttribute('data-active', 'false');
    await expect(artifactsFace).toHaveAttribute('data-active', 'true');

    await authorFace.click();
    await expect(authorFace).toHaveAttribute('data-active', 'true');
    await expect(authorFace).toHaveAttribute('data-active', 'true');
    await expect(conversationSelected).toHaveCount(0);

    // Without a document Author is gone, so Activity stands in until it returns.
    await page.getByTestId('tab-conversation').click();
    await expect(activityFace).toHaveAttribute('data-active', 'true');
    await expect(authorFace).toHaveCount(0);

    await authorTab.click();
    await expect(authorFace).toHaveAttribute('data-active', 'true');

    await page.getByTestId('tab-conversation').click();
    await expect(activityFace).toHaveAttribute('data-active', 'true');
    await page.getByTestId('activity-open-agents').click();
    await page.getByTestId('run-open-card-author-dock-agent').click();
    await expect(page.getByRole('region', { name: 'reviewer', exact: true })).toBeVisible();
    await expect(activityFace).toHaveAttribute('data-active', 'true');
    await expect(authorFace).toHaveCount(0);

    await authorTab.click();
    await expect(authorFace).toHaveAttribute('data-active', 'true');
    await expect(conversationSelected).toHaveCount(0);
  } finally {
    removeRunsScope(sessionId);
  }
});

test('keeps an Author artifact editable', async ({ page, cockpit }) => {
  const root = path.join(cockpit.agentDir, 'po-artifacts', cockpit.session.id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'review.png'), Buffer.from(PNG, 'base64'));
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit({
    type: 'tool_execution_start',
    toolCallId: 'artifact-open',
    toolName: 'open_authoring_file',
    args: { path: 'artifact:review.png', alias: 'artifact-review' },
  });
  cockpit.session.emit({
    type: 'tool_execution_end',
    toolCallId: 'artifact-open',
    result: {
      content: [{ type: 'text', text: 'Opened artifact:review.png' }],
      details: {
        path: 'artifact:review.png',
        byteLength: 70,
        alias: 'artifact-review',
        status: 'opening',
        reused: false,
      },
    },
    isError: false,
  });
  const canvas = page.getByTestId('author-document');
  await expect(canvas).toBeVisible();
  await expect(canvas).toBeVisible();
  await expect(canvas).toContainText('artifact-review · review.png');
  await expect(canvas.getByRole('img')).toBeVisible();
  await expect.poll(() => canvas.getByRole('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
  // On desktop the tool palette lives in the dock's Author face; the in-canvas row is phone-only.
  await page.getByTestId('dock-tab-authoring').click();
  await expect(page.getByTestId('dock-tab-authoring')).toHaveAttribute('data-active', 'true');
  await expect(page.getByTestId('activity-dock').getByRole('button', { name: 'Draw' })).toBeVisible();
  await expect(page.getByTestId('artifact-preview')).toHaveCount(0);
});

async function shoot(page: Page, template: string, state: string): Promise<void> {
  if (RUNTIME_SHOTS === undefined) return;
  const name = template.replace('po-template-', '');
  await page.screenshot({
    path: path.join(RUNTIME_SHOTS, name, 'Authoring', 'runtime', `${state}.png`),
    fullPage: true,
  });
}

for (const template of [ADVANCED, ELEGANT, DESKTOP]) {
  test.describe('a file canvas keeps its conversation beside it', () => {
    test.use({ template, viewport: { width: 1280, height: 800 } });

    test(`${template} asks Po from the canvas through the rail and a narrow sheet`, async ({ page, cockpit }) => {
      await page.goto(cockpit.sessionUrl);
      await cockpit.session.waitForAttach();
      await expect(page.locator('[data-template]')).toHaveAttribute('data-template', template);
      openReviewCanvas(cockpit);
      const canvas = page.getByTestId('author-document');
      const prompt = page.getByTestId('composer-input');
      const askPo = page.getByTestId('ask-po');
      const conversationFace = page.getByTestId(
        template === DESKTOP ? 'desktop-face-conversation' : 'dock-tab-conversation',
      );
      const selected = template === DESKTOP ? 'aria-pressed' : 'data-active';
      await expect(canvas).toBeVisible();

      // Wide, the main column holds only the canvas; the cue opens the rail's Conversation and focuses its prompt.
      await expect(prompt).toHaveCount(0);
      await askPo.click();
      await expect(conversationFace).toHaveAttribute(selected, 'true');
      await expect(prompt).toBeFocused();
      await expect(askPo).toHaveCount(0);
      await prompt.fill('Make the logo larger');
      await shoot(page, template, 'rail-conversation');

      // Closing the rail keeps the typed draft for when the person asks again.
      if (template === DESKTOP) await conversationFace.click();
      else await page.getByTestId('activity-close').click();
      await expect(prompt).toHaveCount(0);
      await expect(askPo).toBeVisible();
      await shoot(page, template, 'rail-closed-cue');
      await askPo.click();
      await expect(prompt).toHaveValue('Make the logo larger');
      await page.getByTestId('composer-send').click();
      const sent = await cockpit.session.waitForCommand('prompt');
      expect(sent.message).toBe(REVIEW_PROMPT);

      // Narrow, the cue opens a sheet over the lower canvas, and Escape hands focus back to the cue.
      await page.setViewportSize({ width: 390, height: 844 });
      // Elegant's docked session rail stays open as an overlay when a wide window narrows, so put it away first.
      if (template === ELEGANT) await page.getByTestId('mobile-sessions-close').click();
      await expect(askPo).toBeVisible();
      await askPo.click();
      const sheet = page.getByTestId('conversation-sheet');
      await expect(sheet).toBeVisible();
      await expect(canvas).toBeVisible();
      await expect(sheet.getByTestId('composer-input')).toBeFocused();
      await shoot(page, template, 'narrow-sheet');
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(askPo).toBeFocused();

      if (template === ADVANCED) {
        // Advanced docks its rail only from 1024px, so 900px still gets the sheet.
        await page.setViewportSize({ width: 900, height: 800 });
        await askPo.click();
        await expect(page.getByTestId('conversation-sheet')).toBeVisible();
        await expect(page.getByTestId('dock-tab-conversation')).toHaveCount(0);
      }
    });
  });
}
