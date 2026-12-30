import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { expect, test } from '../support/cockpit';
import {
  performanceEntries,
  PERFORMANCE_BACKLOG_LIMIT,
  PERFORMANCE_MARKERS,
  seedPerformanceSession,
} from '../support/performanceFixture';

// Test-only inputs: normal regression runs use the current packaged build.
const snapshotRoot = process.env.PO_PERFORMANCE_PACKAGE_ROOT ?? null;
const readyFile = process.env.PO_PERFORMANCE_READY;
test.use({ sessionCount: 2, backlogLimit: PERFORMANCE_BACKLOG_LIMIT, assetPackageRoot: snapshotRoot });

type RenderWork = { markdown: number; streaming: number; tool: number; versions: string[] };

async function renderWork(page: import('@playwright/test').Page): Promise<RenderWork> {
  return page.evaluate(() => (window as unknown as { __poRenderWork: RenderWork }).__poRenderWork);
}

async function scrollToOldestTurn(page: import('@playwright/test').Page): Promise<void> {
  const timeline = page.getByTestId('timeline');
  const oldest = page.getByTestId('entry-assistant').filter({ hasText: 'Fixture turn 0' });
  const tool = page.locator('[data-transcript-entry="tool:perf-large-0-tool"]');
  await expect
    .poll(
      async () => {
        await timeline.evaluate((element) => {
          element.scrollTop = 0;
          element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
          element.dispatchEvent(new Event('scroll', { bubbles: true }));
        });
        return (await oldest.isVisible()) && (await tool.isVisible());
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

// Elegant folds tool calls and omits settled markers. Only these tests require individual entries.
const entryTest = test.extend({ template: 'po-template-advanced' });

entryTest('switches fixed large and small transcripts without losing their contents', async ({ page, cockpit }) => {
  seedPerformanceSession(cockpit.sessions[0], 'large');
  seedPerformanceSession(cockpit.sessions[1], 'small');
  await page.goto(cockpit.sessionUrl);
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.large })).toBeVisible();
  await page.getByTestId('session-card-s2').click();
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.small })).toBeVisible();
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.large })).toHaveCount(0);
  await page.getByTestId('session-card-s1').click();
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.large })).toBeVisible();
  await scrollToOldestTurn(page);
});

entryTest(
  'status updates preserve mounted Markdown and scroll while invalidating tool renderers',
  async ({ page, cockpit }) => {
    seedPerformanceSession(cockpit.session, 'large');
    await page.addInitScript(() => {
      type Fiber = {
        child: Fiber | null;
        flags: number;
        pendingProps?: { entry?: { toolCallId?: string }; text?: string };
        sibling: Fiber | null;
        type?: unknown;
      };
      type Root = { current: Fiber };
      const work = { markdown: 0, streaming: 0, tool: 0, versions: [] as string[] };
      let previousFibers = new WeakSet<Fiber>();
      (window as unknown as { __poRenderWork: typeof work }).__poRenderWork = work;
      (window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        inject(renderer: { version?: string }) {
          if (renderer.version) work.versions.push(renderer.version);
          return 1;
        },
        onCommitFiberRoot(_rendererId: number, root: Root) {
          const committedFibers = new WeakSet<Fiber>();
          const visit = (fiber: Fiber | null): void => {
            if (fiber === null) return;
            committedFibers.add(fiber);
            const props = fiber.pendingProps;
            // A bailed-out subtree can reuse the previous fiber with its old PerformedWork flag.
            // Count only fresh work-in-progress fibers committed this time.
            if (!previousFibers.has(fiber) && (fiber.flags & 1) !== 0 && typeof fiber.type === 'function') {
              if (props?.entry?.toolCallId === 'perf-large-0-tool') work.tool += 1;
              if (props?.text?.includes('PERF_LARGE_READY')) work.markdown += 1;
              if (props?.text?.startsWith('STREAM_RENDER_MARKER')) work.streaming += 1;
            }
            visit(fiber.child);
            visit(fiber.sibling);
          };
          visit(root.current);
          previousFibers = committedFibers;
        },
        onCommitFiberUnmount() {},
      };
    });

    await page.goto(cockpit.sessionUrl);
    await cockpit.session.waitForAttach();
    await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.large })).toBeVisible();
    await scrollToOldestTurn(page);
    await expect(page.locator('[data-transcript-entry="tool:perf-large-0-tool"]')).toBeVisible();
    expect((await renderWork(page)).versions).toContain('19.3.0');

    const heldScrollTop = await page.getByTestId('timeline').evaluate((element) => {
      if (element.scrollHeight <= element.clientHeight) throw new Error('The performance transcript must overflow.');
      return element.scrollTop;
    });

    const beforeStatus = await renderWork(page);
    const beforeJumpCount = await page.getByTestId('timeline-jump').count();
    expect(beforeStatus.markdown).toBeGreaterThan(0);
    expect(beforeStatus.tool).toBeGreaterThan(0);
    cockpit.session.emit({
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: 'po-preset',
      statusText: '[copilot]',
    });
    await expect(page.getByTestId('selection-preset')).toHaveText('copilot');
    const afterStatus = await renderWork(page);
    expect(afterStatus.markdown).toBe(beforeStatus.markdown);
    expect(afterStatus.tool).toBeGreaterThan(beforeStatus.tool);
    await expect(page.getByTestId('timeline-jump')).toHaveCount(beforeJumpCount);
    expect(await page.getByTestId('timeline').evaluate((element) => element.scrollTop)).toBe(heldScrollTop);

    // Keep the live tail mounted while remaining far enough away for the jump affordance.
    await page.getByTestId('timeline').evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 100;
      element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
      element.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    cockpit.session.emit({ type: 'agent_start' });
    cockpit.session.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'STREAM_RENDER_MARKER first' },
    });
    await expect(page.getByTestId('entry-assistant').last()).toContainText('STREAM_RENDER_MARKER first');
    const beforeStreamChange = await renderWork(page);

    cockpit.session.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: ' second' },
    });
    await expect(page.getByTestId('entry-assistant').last()).toContainText('STREAM_RENDER_MARKER first second');
    expect((await renderWork(page)).streaming).toBeGreaterThan(beforeStreamChange.streaming);
  },
);

async function expectMountedGeometry(page: import('@playwright/test').Page): Promise<void> {
  await expect
    .poll(async () =>
      page
        .getByTestId('timeline')
        .locator('[data-index]')
        .evaluateAll((elements) => {
          const rows = elements
            .map((element) => ({
              index: Number(element.getAttribute('data-index')),
              rect: element.getBoundingClientRect(),
              content: element.firstElementChild?.getBoundingClientRect(),
              padding: parseFloat(getComputedStyle(element).paddingBottom),
            }))
            .sort((a, b) => a.index - b.index);
          if (rows.length < 2) return ['Too few mounted rows'];
          const errors: string[] = [];
          for (let index = 0; index < rows.length; index += 1) {
            const row = rows[index]!;
            if (!row.content || row.content.height <= 0) errors.push(`Empty row ${row.index}`);
            else if (Math.abs(row.rect.bottom - row.content.bottom - row.padding) > 1)
              errors.push(`Internal excess gap in row ${row.index}`);
            const previous = rows[index - 1];
            // Only adjacent mounted units: virtualized leading/trailing space is intentional.
            if (previous && row.index === previous.index + 1 && Math.abs(row.rect.top - previous.rect.bottom) > 1)
              errors.push(`Overlap or gap between ${previous.index} and ${row.index}`);
          }
          return errors;
        }),
    )
    .toEqual([]);
}

entryTest('journal-first completion and shared settlement keep unique mounted rows', async ({ page, cockpit }) => {
  const duplicateKeys: string[] = [];
  page.on('console', (message) => {
    if (/same key|unique.*key/i.test(message.text())) duplicateKeys.push(message.text());
  });
  cockpit.session.replaceEntries(performanceEntries('small'));
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.small })).toBeVisible();
  const message = {
    id: 'geometry-completion',
    role: 'assistant',
    content: [{ type: 'text', text: 'GEOMETRY_COMPLETION\n\n' + 'A tall completed paragraph. '.repeat(80) }],
  };
  const runId = 'geometry-run';
  const completion = { id: message.id, type: 'message', message };
  const settlement = {
    id: 'geometry-settlement',
    type: 'custom',
    customType: 'po.agent-settled',
    data: { runId, tools: 0 },
  };
  // message_end refreshes the paged durable transcript, so its journal must agree.
  cockpit.session.replaceEntries([...performanceEntries('small'), completion, settlement]);
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({ type: 'message_start', message: { ...message, content: [] } });
  cockpit.session.emit({ type: 'entry_appended', entry: { id: message.id, type: 'message', message } });
  cockpit.session.emit({ type: 'message_end', entryId: message.id, message });
  cockpit.session.emit({ type: 'message_end', entryId: message.id, message });
  cockpit.session.emit({
    type: 'entry_appended',
    entry: {
      id: 'geometry-settlement',
      type: 'custom',
      customType: 'po.agent-settled',
      data: { runId, tools: 0 },
    },
  });
  cockpit.session.emit({ type: 'agent_settled', runId });
  await expect(page.getByTestId('entry-assistant').filter({ hasText: 'GEOMETRY_COMPLETION' })).toHaveCount(1);
  await page.getByTestId('timeline').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  // At the live tail, the shared journal/live run contributes exactly one marker.
  await expect(page.getByTestId('entry-settled')).toHaveCount(1);
  await expect(page.getByTestId('entry-settled')).toBeVisible();
  await expectMountedGeometry(page);
  expect(duplicateKeys).toEqual([]);
});

test('aggregate streaming and same durable IDs across sessions remeasure mounted geometry', async ({
  page,
  cockpit,
}) => {
  const duplicateKeys: string[] = [];
  page.on('console', (message) => {
    if (/same key|unique.*key/i.test(message.text())) duplicateKeys.push(message.text());
  });
  const short = performanceEntries('small');
  const tall = short.map((entry) => {
    const message = entry.message as { role: string; content: unknown[] };
    return message.role === 'assistant'
      ? {
          ...entry,
          message: {
            ...message,
            content: [
              { type: 'text', text: 'TALL_SESSION\n\n' + 'Different height for the same durable ID. '.repeat(100) },
            ],
          },
        }
      : entry;
  });
  cockpit.sessions[0].replaceEntries(short);
  cockpit.sessions[1].replaceEntries(tall);
  await page.goto(cockpit.sessionUrl);
  await cockpit.session.waitForAttach();
  await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.small })).toBeVisible();
  await expectMountedGeometry(page);
  await page.getByTestId('session-card-s2').click();
  await expect(page.getByTestId('entry-assistant').last()).toContainText('TALL_SESSION');
  await expectMountedGeometry(page);
  await page.getByTestId('session-card-s1').click();
  await expect(page.getByTestId('entry-assistant').last()).toContainText(PERFORMANCE_MARKERS.small);
  await expectMountedGeometry(page);
  cockpit.session.emit({ type: 'agent_start' });
  cockpit.session.emit({ type: 'message_start', message: { id: 'geometry-stream', role: 'assistant', content: [] } });
  for (const text of ['AGGREGATE_SHORT', '\n\nAGGREGATE_TALL\n\n' + 'Streaming changes row height. '.repeat(100)]) {
    // The existing fixture supplies both the delta and the accumulated message.
    cockpit.session.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    });
    await expect(page.getByTestId('entry-assistant').last()).toContainText(text.trim().split('\n')[0]!);
    await expectMountedGeometry(page);
  }
  await expect(page.getByTestId('entry-assistant').last()).toContainText('AGGREGATE_SHORT');
  expect(duplicateKeys).toEqual([]);
});

test('serves an opt-in production fixture for Playwriter profiling', async ({ cockpit }) => {
  test.skip(readyFile === undefined, 'Set PO_PERFORMANCE_READY to hold an isolated profiling server.');
  if (readyFile === undefined) return;
  if (snapshotRoot === null) throw new Error('Manual profiling requires an immutable PO_PERFORMANCE_PACKAGE_ROOT.');
  test.setTimeout(0);
  seedPerformanceSession(cockpit.sessions[0], 'large');
  seedPerformanceSession(cockpit.sessions[1], 'small');
  const destination = path.resolve(readyFile);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const stopFile = `${destination}.stop`;
  if (fs.existsSync(stopFile)) throw new Error('Choose a fresh performance ready-file path for this profiling run.');
  // Creating stopFile releases the fixture through normal Playwright cleanup.
  const stopped = new Promise<void>((resolve, reject) => {
    const watcher = fs.watch(path.dirname(destination), () => {
      if (fs.existsSync(stopFile)) {
        watcher.close();
        resolve();
      }
    });
    watcher.once('error', (error) => {
      watcher.close();
      reject(error);
    });
  });
  fs.writeFileSync(
    destination,
    JSON.stringify(
      {
        url: cockpit.url,
        packageRoot: snapshotRoot,
        sessions: ['s1', 's2'],
        markers: PERFORMANCE_MARKERS,
        logicalInputSha256: createHash('sha256')
          .update(JSON.stringify([performanceEntries('large'), performanceEntries('small')]))
          .digest('hex'),
        stopFile,
      },
      null,
      2,
    ),
  );
  await stopped;
});

test.describe('100-session scale fixture', () => {
  // Fixture setup opens 100 real sessions serially, before the switch samples start.
  test.describe.configure({ timeout: 600_000 });
  test.use({ sessionCount: 100, backlogLimit: PERFORMANCE_BACKLOG_LIMIT, assetPackageRoot: snapshotRoot });

  test('switches across 100 sessions over 2 visit cycles without losing rendered state', async ({ page, cockpit }) => {
    expect(cockpit.sessions).toHaveLength(100);
    for (let i = 0; i < cockpit.sessions.length; i += 1) {
      seedPerformanceSession(cockpit.sessions[i], i % 10 === 0 ? 'large' : 'small');
    }
    await page.goto(cockpit.sessionUrl);
    await expect(page.getByTestId('entry-assistant').filter({ hasText: PERFORMANCE_MARKERS.large })).toBeVisible();

    const visitedIds = ['s2', 's11', 's25', 's50', 's75', 's99', 's1'];
    const switchLatenciesMs: number[] = [];
    for (let cycle = 0; cycle < 2; cycle += 1) {
      for (const id of visitedIds) {
        const index = Number(id.slice(1)) - 1;
        const expectedMarker = index % 10 === 0 ? PERFORMANCE_MARKERS.large : PERFORMANCE_MARKERS.small;
        const started = performance.now();
        await page.getByTestId(`session-card-${id}`).click();
        await expect(page.getByTestId('entry-assistant').filter({ hasText: expectedMarker })).toBeVisible();
        switchLatenciesMs.push(Math.round(performance.now() - started));
      }
    }
    expect(switchLatenciesMs.length).toBe(visitedIds.length * 2);
    await test.info().attach('session-switch-latencies', {
      body: JSON.stringify({ sessionCount: cockpit.sessions.length, visitedIds, switchLatenciesMs }),
      contentType: 'application/json',
    });
  });
});

// One create per fresh population. Use --repeat-each to sample without accumulating new sessions.
if (process.env.PO_PERFORMANCE_CREATE) {
  for (const total of [1, 100, 200]) {
    for (const workspaceCount of [1, 4]) {
      for (const dormantSessionCount of total === 1 ? [0, 1] : [0, total, total / 2]) {
        const sessionCount = total - dormantSessionCount;
        test.describe('create performance ' + [total, workspaceCount, dormantSessionCount].join('/'), () => {
          test.use({ sessionCount, dormantSessionCount, workspaceCount });
          test('workspace create to usable composer', async ({ page, cockpit }) => {
            await page.addInitScript(() => localStorage.setItem('po.other-workspaces-open', 'true'));
            await page.goto(cockpit.sessionUrl);
            if (sessionCount) await cockpit.session.waitForAttach(60_000);
            const workspace = cockpit.workspaces[0]!.id;
            const open = page.getByTestId('workspace-new-session-' + workspace);
            await open.waitFor();
            const dialogStart = performance.now();
            await open.click();
            await page.getByTestId('new-session-dialog').waitFor();
            const dialogMs = performance.now() - dialogStart;
            await page.getByTestId('new-session-name').fill('Latency probe');
            const requests: string[] = [];
            page.on('request', (request) => {
              const pathname = new URL(request.url()).pathname;
              if (pathname.startsWith('/api/')) requests.push(request.method() + ' ' + pathname);
            });
            const response = page.waitForResponse(
              (r) =>
                r.request().method() === 'POST' &&
                new URL(r.url()).pathname === '/api/workspaces/' + workspace + '/sessions',
            );
            const start = performance.now();
            await page.getByTestId('new-session-create').click();
            const result = await response;
            expect(result.status()).toBe(201);
            const httpMs = performance.now() - start;
            const created = cockpit.sessions[sessionCount]!;
            await created.waitForCommand('get_state', 30_000);
            const attachMs = performance.now() - start;
            await page.waitForURL('**/session/' + created.id);
            await page.getByTestId('composer-input').fill('ready');
            await expect(page.getByTestId('composer-send')).toBeEnabled();
            const composerMs = performance.now() - start;
            const payload = await result.json();
            expect(payload.sessionId).toBe(created.id);
            expect(requests.filter((r) => r === 'POST /api/workspaces/' + workspace + '/sessions')).toHaveLength(1);
            if (payload.session) expect(requests.filter((r) => r.endsWith('/sessions/' + created.id))).toHaveLength(0);
            expect(requests.filter((r) => r.includes('/transcript') && !r.includes(created.id))).toHaveLength(0);
            fs.appendFileSync(
              process.env.PO_PERFORMANCE_CREATE!,
              JSON.stringify({
                total,
                workspaceCount,
                dormantSessionCount,
                dialogMs,
                httpMs,
                attachMs,
                composerMs,
                requests,
                inline: Boolean(payload.session),
                reduced: process.env.PO_PERFORMANCE_REDUCED === '1',
              }) + '\n',
            );
          });
        });
      }
    }
  }
}
