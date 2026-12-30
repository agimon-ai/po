import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '../support/cockpit';
import { writeRunnerRecord } from '../support/runnerRuns';

// These specs assert Advanced's expanded tool cards, Queue button and text Steer label; Elegant is the default.
test.use({ template: 'po-template-advanced' });
test('sends a prompt and shows it in the timeline', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('composer-input').fill('widen the parity gate');
  await page.getByTestId('composer-send').click();

  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('widen the parity gate');
  await expect(page.getByTestId('entry-user')).toHaveText(/widen the parity gate/);
});

test('streams the assistant reply as it arrives', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Looking ' } });
  await expect(page.getByTestId('entry-assistant')).toContainText('Looking');
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'true');

  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'at the gate.' },
  });
  cockpit.session.emit({ type: 'agent_settled' });

  await expect(page.getByTestId('entry-assistant')).toContainText('Looking at the gate.');
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'false');
});

test('renders a tool call from running to finished', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({
    type: 'tool_execution_start',
    toolCallId: 'call-1',
    toolName: 'bash',
    args: { command: 'pnpm nx test po' },
  });

  const card = page.getByTestId('entry-tool');
  await expect(card).toHaveAttribute('data-tool-state', 'running');
  await expect(card).toContainText('pnpm nx test po');
  await card.getByTestId('tool-expand').click();
  cockpit.session.emit({
    type: 'tool_execution_update',
    toolCallId: 'call-1',
    partialResult: { content: [{ type: 'text', text: 'running 4 tests' }] },
  });
  await expect(page.getByTestId('tool-result-bash-output')).toContainText('running 4 tests');

  cockpit.session.emit({
    type: 'tool_execution_end',
    toolCallId: 'call-1',
    result: {
      content: [{ type: 'text', text: 'Tests 11 passed (11)' }],
      details: { tail: 'Tests 11 passed (11)', tailLines: 1, exitCode: 0 },
    },
    isError: false,
  });

  await expect(card).toHaveAttribute('data-tool-state', 'ok');
  await expect(page.getByTestId('tool-result-bash-output')).toContainText('11 passed');
});

test('marks a failed tool call as an error', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({
    type: 'tool_execution_start',
    toolCallId: 'call-2',
    toolName: 'bash',
    args: { command: 'false' },
  });
  cockpit.session.emit({
    type: 'tool_execution_end',
    toolCallId: 'call-2',
    result: { content: [{ type: 'text', text: 'exit 1' }] },
    isError: true,
  });

  await expect(page.getByTestId('entry-tool')).toHaveAttribute('data-tool-state', 'error');
});

test('steers a running agent and immediately shows the message in the conversation', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({ type: 'agent_start' });
  await expect(page.getByTestId('composer-send')).toHaveText('Steer');

  await page.getByTestId('composer-input').fill('also check the cold start budget');
  await page.getByTestId('composer-send').click();

  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent.message).toBe('also check the cold start budget');
  expect(sent.streamingBehavior).toBe('steer');
  await expect(page.getByTestId('composer-input')).toHaveValue('');
  await expect(page.getByTestId('entry-user')).toHaveCount(1);
  await expect(page.getByTestId('entry-user')).toContainText('also check the cold start budget');
  await expect(page.getByTestId('composer-send')).toHaveText('Steer');

  cockpit.session.emit({ type: 'agent_settled' });
  await expect(page.getByTestId('entry-user')).toHaveCount(1);
  await expect(page.getByTestId('entry-user')).toContainText('also check the cold start budget');
});

test('keeps the draft without publishing an unconfirmed message when Steer is rejected', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  cockpit.session.emit({ type: 'agent_start' });
  await expect(page.getByTestId('composer-send')).toHaveText('Steer');
  cockpit.session.deferCommand('prompt');
  await page.getByTestId('composer-input').fill('keep this draft');
  await page.getByTestId('composer-send').click();
  const sent = await cockpit.session.waitForCommand('prompt');
  expect(sent).toMatchObject({ message: 'keep this draft', streamingBehavior: 'steer' });
  await expect(page.getByTestId('entry-user')).toHaveCount(0);
  await expect(page.getByTestId('composer-input')).toHaveValue('keep this draft');
  await expect(page.getByTestId('composer-send')).toBeDisabled();

  cockpit.session.emit({ type: 'response', command: 'prompt', success: false, error: 'Rejected.' });
  await expect(page.getByTestId('composer-send')).toBeEnabled();
  await expect(page.getByTestId('composer-input')).toHaveValue('keep this draft');
  await expect(page.getByTestId('entry-user')).toHaveCount(0);
});

test('aborts a running turn', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({ type: 'agent_start' });
  await page.getByTestId('composer-abort').click();

  await cockpit.session.waitForCommand('abort');
});

test('queues a follow-up', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await page.getByTestId('composer-input').fill('then run the packed-install gate');
  await page.getByTestId('composer-queue').click();

  const sent = await cockpit.session.waitForCommand('enqueue_automatic');
  expect(sent.message).toBe('then run the packed-install gate');
});

test('surfaces an agent error in the timeline', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  cockpit.session.emit({ type: 'error', message: 'the provider refused the request' });

  await expect(page.getByTestId('entry-notice')).toContainText('the provider refused the request');
});

test('previews the files a prompt mentions and renders the reply as markdown', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  const cwd = cockpit.session.cwd;
  fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'docs', 'happy-jump.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(cwd, 'notes', 'plan.md'), '# Plan\n');
  await page.getByTestId('composer-input').fill('@docs/happy-jump.svg and @notes/plan.md look');
  await page.getByTestId('composer-send').click();
  await cockpit.session.waitForCommand('prompt');

  const stack = page.locator('[data-slot="attachment-card-stack"]');
  const card = stack.locator('[data-slot="attachment-card"]');
  await expect(stack.locator('[data-slot="attachment-card-count"]')).toHaveText('1 / 2');
  await expect(card).toHaveAttribute('data-kind', 'mention');
  await expect(card).toContainText('@docs/happy-jump.svg');
  await expect(card.locator('img')).toHaveAttribute('src', /^blob:/u);
  await stack.locator('[data-slot="attachment-card-next"]').click();
  await expect(stack.locator('[data-slot="attachment-card-count"]')).toHaveText('2 / 2');
  await expect(card).toHaveAttribute('data-kind', 'mention');
  await expect(card).toContainText('@notes/plan.md');
  // A file plugin that can open the path claims the mention, so it opens in a tab rather than downloading.
  await expect(card.getByRole('button', { name: 'Open plan.md' })).toBeVisible();

  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '**Bold** and `code`\n\n- item' },
  });
  cockpit.session.emit({ type: 'agent_settled' });

  const reply = page.getByTestId('entry-assistant');
  await expect(reply.locator('strong')).toHaveText('Bold');
  await expect(reply.locator('code')).toHaveText('code');
  await expect(reply.locator('li')).toHaveText('item');
});

test('follows the newest reply, and stops following once the reader scrolls back', async ({ page, cockpit }) => {
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  const timeline = page.getByTestId('timeline');
  const atBottom = () =>
    timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight < 48);

  cockpit.session.emit({ type: 'agent_start' });
  for (let line = 0; line < 60; line += 1) {
    cockpit.session.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: `line ${String(line)}\n` },
    });
  }
  await expect(timeline).toContainText('line 59');
  // A run the reader is watching keeps the newest line in view.
  await expect.poll(atBottom).toBe(true);
  await expect(page.getByTestId('timeline-jump')).toBeHidden();

  // A small gap below is still following. New output closes it instead of making
  // the reader click through when they were already near the live tail.
  await timeline.evaluate((element) => {
    element.scrollTop = element.scrollHeight - element.clientHeight - 150;
  });
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'arrived near the bottom\n' },
  });
  await expect(timeline).toContainText('arrived near the bottom');
  await expect.poll(atBottom).toBe(true);

  // Reading back through the transcript unpins it: more output must not yank
  // the reader to the bottom mid-sentence.
  await timeline.hover();
  await page.mouse.wheel(0, -10_000);
  await expect.poll(() => timeline.evaluate((element) => element.scrollTop)).toBe(0);
  const readingPosition = await timeline.evaluate((element) => ({
    top: element.scrollTop,
    height: element.scrollHeight,
  }));
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'arrived while reading\n' },
  });
  await expect(timeline).toContainText('arrived while reading');
  // The jump was already visible after scrolling back. Wait for the new row's
  // virtual measurement before checking that output grew without moving us.
  await expect.poll(() => timeline.evaluate((element) => element.scrollHeight)).toBeGreaterThan(readingPosition.height);
  await expect(page.getByTestId('timeline-jump')).toBeVisible();
  const heldPosition = await timeline.evaluate((element) => ({ top: element.scrollTop, height: element.scrollHeight }));
  expect(heldPosition.top).toBe(readingPosition.top);
  expect(heldPosition.height).toBeGreaterThan(readingPosition.height);
  expect(await atBottom()).toBe(false);

  // The way back is one click, and it starts following again.
  await page.getByTestId('timeline-jump').click();
  await expect.poll(atBottom).toBe(true);
  await expect(page.getByTestId('timeline-jump')).toBeHidden();

  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'and after that\n' },
  });
  await expect(timeline).toContainText('and after that');
  await expect.poll(atBottom).toBe(true);
});

test('opens a finished conversation at its newest line, and returns there from another tab', async ({
  page,
  cockpit,
}) => {
  // A long final reply is what the virtualizer's 80px estimate gets most wrong:
  // pinning once against the estimate lands in the middle of the reply.
  const report = Array.from({ length: 150 }, (_, line) => `- report line ${String(line)}`).join('\n');
  cockpit.session.replaceEntries([
    ...Array.from({ length: 20 }, (_, index) => ({
      type: 'message',
      id: `q${String(index)}`,
      message: { role: 'user', content: [{ type: 'text', text: `question ${String(index)}` }] },
    })),
    {
      type: 'message',
      id: 'final',
      message: { role: 'assistant', content: [{ type: 'text', text: `${report}\n\nverdict: done` }] },
    },
  ]);
  const runner = writeRunnerRecord(cockpit.runnerStore, 's1', { id: 'runner-api', name: 'api', command: 'pnpm dev' });

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  const timeline = page.getByTestId('timeline');
  const atBottom = () =>
    timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight < 48);
  await expect(timeline).toContainText('verdict: done');
  await expect.poll(atBottom).toBe(true);

  // The dock subscribes to runner lifecycle snapshots, not extension status text.
  cockpit.publishSessionEvent('runner_runs', 's1', { runs: [runner] });
  await page.getByTestId('activity-runner-runner-api').click();
  await expect(page.getByTestId('runner-log-panel')).toBeVisible();
  await page.getByTestId('tab-conversation').click();
  await expect(timeline).toContainText('verdict: done');
  await expect.poll(atBottom).toBe(true);
});
test('opens a session that ran before this page with its transcript intact', async ({ page, cockpit }) => {
  cockpit.session.replaceEntries([
    { type: 'message', id: 'e1', message: { role: 'user', content: [{ type: 'text', text: 'widen the gate' }] } },
    {
      type: 'message',
      id: 'e2',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking the tree' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'git status' } },
        ],
      },
    },
    {
      type: 'message',
      id: 'e3',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'M src/index.ts' }],
        isError: false,
      },
    },
  ]);

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();

  await expect(page.getByTestId('entry-user')).toHaveText(/widen the gate/);
  await expect(page.getByTestId('entry-assistant')).toContainText('checking the tree');
  // Restored history is finished history: no streaming cursor, and the tool
  // card shows its outcome rather than sitting at RUNNING forever.
  await expect(page.getByTestId('entry-assistant')).toHaveAttribute('data-streaming', 'false');
  await expect(page.getByTestId('entry-tool')).toHaveAttribute('data-tool-state', 'ok');
  await expect(page.getByTestId('entry-tool')).toContainText('bash');

  // A live turn continues the same transcript rather than replacing it.
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'and now' } });
  await expect(page.getByTestId('entry-assistant').nth(1)).toContainText('and now');
  await expect(page.getByTestId('entry-user')).toHaveCount(1);
});

test('a reload does not double a restored transcript', async ({ page, cockpit }) => {
  cockpit.session.replaceEntries([
    { type: 'message', id: 'e1', message: { role: 'user', content: [{ type: 'text', text: 'only once' }] } },
  ]);

  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('entry-user')).toHaveCount(1);

  // The reload replays the hub's ring, which already holds the restored entry.
  await page.reload();
  await expect(page.getByTestId('entry-user')).toHaveCount(1);
  await expect(page.getByTestId('entry-user')).toHaveText(/only once/);
});

test('loads cwd markdown images as blobs without refetching while streaming', async ({ page, cockpit }) => {
  const cwd = cockpit.session.cwd;
  const imagePath = path.join(cwd, 'markdown-image.png');
  fs.writeFileSync(
    imagePath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  fs.mkdirSync(path.join(cwd, 'docs', 'images'), { recursive: true });
  const nestedSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="green"/></svg>';
  fs.writeFileSync(path.join(cwd, 'docs', 'images', 'shot.svg'), nestedSvg);
  fs.writeFileSync(path.join(cwd, 'docs', 'review.md'), '![nested](images/shot.svg)');
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  let requests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/file')) requests++;
  });
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: `![relative](markdown-image.png)

![absolute](${imagePath})

![outside](/outside-cwd-image.png)

`,
    },
  });
  for (const alt of ['relative', 'absolute']) {
    const image = page.getByRole('img', { name: alt, exact: true });
    await expect(image).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  }
  await expect(page.getByTestId('entry-assistant').getByRole('alert')).toContainText('outside (unavailable)');
  const count = requests;
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'Still streaming.' },
  });
  await expect(page.getByTestId('entry-assistant')).toContainText('Still streaming.');
  expect(requests).toBe(count);
  cockpit.session.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '\n\n[review](docs/review.md)' },
  });
  await page.getByTestId('markdown-file-link').filter({ hasText: 'review' }).click();
  const nested = page.getByTestId('author-markdown').getByRole('img', { name: 'nested', exact: true });
  await expect(nested).toHaveAttribute('src', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(nestedSvg));
  await expect(nested).toBeVisible();
  await expect(nested).toHaveJSProperty('naturalWidth', 20);
  await expect(nested).toHaveJSProperty('naturalHeight', 20);
});

test.describe('session switch scroll restoration', () => {
  test.use({ sessionCount: 2 });

  const makeOverflowEntries = (prefix: string, finalMarker: string) => {
    const report = Array.from({ length: 120 }, (_, line) => `- ${prefix} report line ${String(line)}`).join('\n');
    return [
      ...Array.from({ length: 24 }, (_, index) => ({
        type: 'message',
        id: `${prefix}-q-${String(index)}`,
        message: { role: 'user', content: [{ type: 'text', text: `${prefix} question ${String(index)}` }] },
      })),
      {
        type: 'message',
        id: `${prefix}-final`,
        message: { role: 'assistant', content: [{ type: 'text', text: `${report}\n\n${finalMarker}` }] },
      },
    ];
  };

  test.describe('Elegant transitions', () => {
    test.use({ template: 'po-template-elegant', sessionCount: 3 });

    test('records conversation frames across switches', async ({ page, cockpit }, info) => {
      const [long, short, empty] = cockpit.sessions;
      const entries = makeOverflowEntries('long', 'long-end');
      const output = Array.from({ length: 160 }, (_, i) => `result line ${i}`).join('\n');
      long!.replaceEntries([
        ...entries.slice(0, -1),
        {
          type: 'message',
          id: 'call',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'check', name: 'bash', arguments: { command: 'pnpm test' } }],
          },
        },
        {
          type: 'message',
          id: 'result',
          message: {
            role: 'toolResult',
            toolCallId: 'check',
            toolName: 'bash',
            content: [{ type: 'text', text: output }],
            isError: false,
          },
        },
        entries.at(-1)!,
      ]);
      short!.replaceEntries(makeOverflowEntries('short', '').slice(0, 1));
      empty!.replaceEntries([]);
      // Force a real older-page request even when the default page fits this entire fixture.
      let olderRequests = 0;
      await page.route(`**/sessions/${long!.id}/transcript*`, async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.has('cursor')) olderRequests++;
        url.searchParams.set('limit', '16');
        await route.continue({ url: url.href });
      });
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(`**/sessions/${short!.id}/transcript*`, async (route) => {
        await delayed;
        await route.continue();
      });
      await page.goto(cockpit.sessionUrl);
      const timeline = page.getByTestId('timeline');
      await expect(timeline).toContainText('long-end');
      let savedGap = 0;
      for (const [index, target] of [short!, empty!, long!, short!, long!].entries()) {
        if (index === 3) {
          savedGap = await timeline.evaluate(
            (node) =>
              new Promise<number>((resolve) => {
                node.addEventListener('scroll', () => resolve(node.scrollHeight - node.clientHeight - node.scrollTop), {
                  once: true,
                });
                node.scrollTop -= 500;
              }),
          );
          expect(savedGap).toBeGreaterThan(400);
        }
        const row = page.getByTestId(`session-open-${target.id}`);
        await row.evaluate((button) => {
          const frames: unknown[] = [];
          const sample = () => {
            const find = (id: string) => document.querySelector(`[data-testid="${id}"]`);
            const list = find('timeline');
            const rect = list?.getBoundingClientRect();
            const anchor = Array.from(list?.querySelectorAll('[data-anchor-key]') ?? []).find((node) => {
              const box = node.getBoundingClientRect();
              return rect && box.bottom > rect.top && box.top < rect.bottom;
            });
            frames.push({
              top: rect?.top,
              bottom: rect?.bottom,
              composer: find('composer-input')?.getBoundingClientRect().top,
              row: button.getBoundingClientRect().top,
              rail: find('rail-scroll-content')?.scrollTop,
              anchor: anchor?.getAttribute('data-anchor-key'),
              y: anchor?.getBoundingClientRect().top,
              loading: list?.getAttribute('aria-busy') === 'true',
              empty: Boolean(find('timeline-empty')),
              text: list?.textContent?.slice(0, 90),
              gap: list && list.scrollHeight - list.clientHeight - list.scrollTop,
            });
            request = requestAnimationFrame(sample);
          };
          let request: number;
          sample();
          Object.assign(window, {
            finishTrace: () => {
              cancelAnimationFrame(request);
              return frames;
            },
          });
        });
        await row.click();
        if (index === 0) {
          try {
            await expect(timeline).toHaveAttribute('aria-busy', 'true');
            await page.evaluate(async () => {
              for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
            });
          } finally {
            release();
          }
        }
        await target.waitForAttach();
        if (target === empty) await expect(page.getByTestId('timeline-empty')).toBeVisible();
        else await expect(timeline).toContainText(target === long ? 'long-end' : 'short question');
        const frames = await page.evaluate(async () => {
          for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
          return (
            window as Window & typeof globalThis & { finishTrace(): Array<Record<string, number | string | boolean>> }
          ).finishTrace();
        });
        await info.attach(target.id, { body: JSON.stringify(frames), contentType: 'application/json' });
        for (const key of ['top', 'bottom', 'composer', 'row', 'rail']) {
          const values = frames.map((frame) => Number(frame[key]));
          expect(Math.max(...values) - Math.min(...values), key).toBeLessThanOrEqual(1);
        }
        if (target === short) expect(frames.some((frame) => frame.empty)).toBe(false);
        if (index >= 2) expect(frames.some((frame) => frame.loading)).toBe(false);
        const firstLoading = frames.findIndex((frame) => frame.loading);
        if (index === 0) {
          expect(firstLoading).toBeGreaterThanOrEqual(0);
          expect(frames.slice(firstLoading).some((frame) => String(frame.text).includes('long question'))).toBe(false);
        }
        const visible = frames.filter(
          (frame) => frame.anchor && String(frame.text).includes(target === long ? 'long ' : 'short '),
        );
        if (target !== empty) {
          expect(visible.length).toBeGreaterThan(0);
          for (const frame of visible) {
            expect(Math.abs(Number(frame.gap) - (target === long ? savedGap : 0))).toBeLessThanOrEqual(1);
            expect(Math.abs(Number(frame.y) - Number(visible[0]!.y))).toBeLessThanOrEqual(1);
          }
        }
      }
      await expect
        .poll(async () => {
          await timeline.evaluate((node) => {
            node.scrollTop = 0;
          });
          return timeline.getByText('long question 0', { exact: true }).count();
        })
        .toBe(1);
      expect(olderRequests).toBeGreaterThan(0);
      await page.getByTestId(`session-open-${short!.id}`).click();
      await page.getByTestId(`session-open-${empty!.id}`).click();
      await page.getByTestId(`session-open-${short!.id}`).click();
      await expect(timeline).toContainText('short question');
    });
  });

  test('restores live bottom on A -> B -> A without showing New activity below', async ({ page, cockpit }) => {
    const [sessionA, sessionB] = cockpit.sessions;
    sessionA!.replaceEntries(makeOverflowEntries('alpha', 'alpha-final-marker'));
    sessionB!.replaceEntries(makeOverflowEntries('beta', 'beta-final-marker'));

    await page.goto(cockpit.sessionUrl);
    await sessionA!.waitForAttach();

    const timeline = page.getByTestId('timeline');
    const bottomGap = () =>
      timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);

    await expect(timeline).toContainText('alpha-final-marker');
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('timeline-jump')).toBeHidden();

    // Switch A -> B.
    await page.getByTestId(`session-open-${sessionB!.id}`).click();
    await sessionB!.waitForAttach();
    await expect(timeline).toContainText('beta-final-marker');
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);

    // Emit fresh multi-line growth on A while viewing B, then return to A.
    sessionA!.emit({ type: 'agent_start' });
    sessionA!.emit({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_delta',
        delta: `${Array.from({ length: 30 }, (_, i) => `return growth line ${String(i)}`).join('\n')}\nalpha-return-latest`,
      },
    });
    sessionA!.emit({ type: 'agent_settled' });

    await page.getByTestId(`session-open-${sessionA!.id}`).click();
    await expect(timeline).toContainText('alpha-return-latest');
    await expect.poll(bottomGap).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('timeline-jump')).toBeHidden();
  });

  test('preserves mid-transcript scroll position on A -> B -> A', async ({ page, cockpit }) => {
    const [sessionA, sessionB] = cockpit.sessions;
    sessionA!.replaceEntries(makeOverflowEntries('alpha-mid', 'alpha-mid-final'));
    sessionB!.replaceEntries(makeOverflowEntries('beta-mid', 'beta-mid-final'));

    await page.goto(cockpit.sessionUrl);
    await sessionA!.waitForAttach();

    const timeline = page.getByTestId('timeline');
    await expect(timeline).toContainText('alpha-mid-final');
    await expect
      .poll(() => timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight))
      .toBeLessThanOrEqual(1);

    // Scroll A to a mid-transcript position and let the scroll event persist it.
    const savedTop = await timeline.evaluate(
      (element) =>
        new Promise<number>((resolve) => {
          element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true });
          const target = Math.floor((element.scrollHeight - element.clientHeight) * 0.35);
          element.scrollTop = target;
        }),
    );
    expect(savedTop).toBeGreaterThan(200);
    await expect
      .poll(() => timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight))
      .toBeGreaterThan(300);

    // Switch A -> B -> A.
    await page.getByTestId(`session-open-${sessionB!.id}`).click();
    await sessionB!.waitForAttach();
    await expect(timeline).toContainText('beta-mid-final');

    await page.getByTestId(`session-open-${sessionA!.id}`).click();
    await expect
      .poll(() => timeline.evaluate((element, expectedTop) => Math.abs(element.scrollTop - expectedTop), savedTop))
      .toBeLessThan(100);
    await expect(page.getByTestId('timeline-jump')).toBeHidden();
    const restoredGap = await timeline.evaluate(
      (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
    );
    expect(restoredGap).toBeGreaterThan(200);

    // Browser Back returns to B at the live bottom; Forward returns to A at its mid-transcript offset.
    await page.goBack();
    await expect(timeline).toContainText('beta-mid-final');
    await expect
      .poll(() => timeline.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight))
      .toBeLessThanOrEqual(1);
    await expect(page.getByTestId('timeline-jump')).toBeHidden();

    await page.goForward();
    await expect
      .poll(() => timeline.evaluate((element, expectedTop) => Math.abs(element.scrollTop - expectedTop), savedTop))
      .toBeLessThan(100);
    await expect(page.getByTestId('timeline-jump')).toBeHidden();
  });
});
