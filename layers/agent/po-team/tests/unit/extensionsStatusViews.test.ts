import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AsyncRunStatus } from '../../src/services/asyncExecution';
import type { TrackedAsyncJob } from '../../src/services/asyncJobTracker';
import { formatFleetView, formatNativeRunTranscript, formatRunTranscript } from '../../src/services/statusViews';
import { nodeDiscoveryIo } from '../support/discoveryIo';

const temporaryDirs: string[] = [];

function makeTranscript(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-status-views-'));
  temporaryDirs.push(dir);
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, lines.join('\n'), 'utf-8');
  return file;
}

function assistantLine(text: string): string {
  return JSON.stringify({ recordType: 'message', role: 'assistant', ts: 1, text });
}

function status(overrides: Partial<AsyncRunStatus> = {}): AsyncRunStatus {
  return {
    runId: 'run-1',
    agent: 'worker',
    state: 'running',
    startedAt: 0,
    lastUpdate: 0,
    nudgeTarget: { kind: 'broadcast' },
    ...overrides,
  } as AsyncRunStatus;
}

afterEach(() => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('formatFleetView', () => {
  const now = 60_000;

  function job(overrides: Partial<TrackedAsyncJob> = {}): TrackedAsyncJob {
    return { runId: 'run-1', status: 'running', startedAt: 0, ...overrides };
  }

  it('says so plainly when nothing is tracked, rather than rendering an empty list', () => {
    expect(formatFleetView([], now)).toMatch(/No runs tracked/);
  });

  it('lists each run with its id, so a follow-up call has something to address', () => {
    const text = formatFleetView([job({ runId: 'run-a' }), job({ runId: 'run-b' })], now);

    expect(text).toContain('run-a');
    expect(text).toContain('run-b');
    expect(text).toContain('2 active runs');
  });

  it('surfaces an attention state and its reason', () => {
    const text = formatFleetView(
      [job({ activityState: 'needs_attention', attentionReason: 'missing-deliverable' })],
      now,
    );

    expect(text).toContain('needs_attention');
    expect(text).toContain('missing-deliverable');
  });

  it('reports a run with no status yet as starting rather than as blank', () => {
    expect(formatFleetView([job({ status: undefined })], now)).toContain('starting');
  });

  it('tells the reader how to drill into one run', () => {
    expect(formatFleetView([job()], now)).toContain('transcriptLines: 80');
  });
});

describe('formatRunTranscript', () => {
  it('states a missing transcript without guessing its cause or looking like an empty run', async () => {
    const text = await formatRunTranscript(nodeDiscoveryIo(), status(), 80);
    expect(text).toBe('This run has no transcript to read.');
    expect(text).not.toMatch(/artifacts/i);
  });

  it('explains the absence when the run has no status at all', async () => {
    expect(await formatRunTranscript(nodeDiscoveryIo(), undefined, 80)).toMatch(/No status found/);
  });

  it('reports an unreadable transcript path rather than pretending the run was silent', async () => {
    const text = await formatRunTranscript(
      nodeDiscoveryIo(),
      status({ transcriptPath: '/nonexistent/transcript.jsonl' }),
      80,
    );

    expect(text).toMatch(/could not be read/);
  });

  it('reports an empty transcript distinctly from a missing one', async () => {
    const text = await formatRunTranscript(nodeDiscoveryIo(), status({ transcriptPath: makeTranscript([]) }), 80);

    expect(text).toMatch(/has not written anything yet/);
  });

  it('renders events as plain text, with no ANSI escapes for a model to pay for', async () => {
    const transcriptPath = makeTranscript([assistantLine('hello there')]);

    const text = await formatRunTranscript(nodeDiscoveryIo(), status({ transcriptPath }), 80);

    expect(text).toContain('hello there');
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/\[/);
  });

  it('tails from the END, because the recent lines are the useful ones', async () => {
    const transcriptPath = makeTranscript(Array.from({ length: 10 }, (_, index) => assistantLine(`line ${index}`)));

    const text = await formatRunTranscript(nodeDiscoveryIo(), status({ transcriptPath }), 3);

    expect(text).toContain('line 9');
    expect(text).not.toContain('line 0');
  });

  it('states that it truncated, so a tail is never mistaken for the whole run', async () => {
    const transcriptPath = makeTranscript(Array.from({ length: 10 }, (_, index) => assistantLine(`line ${index}`)));

    expect(await formatRunTranscript(nodeDiscoveryIo(), status({ transcriptPath }), 3)).toMatch(
      /earlier line\(s\) not shown/,
    );
  });

  it('does not claim truncation when everything fits', async () => {
    const transcriptPath = makeTranscript([assistantLine('only line')]);

    expect(await formatRunTranscript(nodeDiscoveryIo(), status({ transcriptPath }), 80)).not.toMatch(/not shown/);
  });
});

describe('formatNativeRunTranscript', () => {
  const message = (message: Record<string, unknown>) => ({ type: 'message', timestamp: 1, message });

  it('renders a durable child page through the same tail, folding each tool result into its call', () => {
    const text = formatNativeRunTranscript(
      [
        message({ role: 'system', content: '' }),
        message({ role: 'user', content: 'inspect the flow' }),
        message({
          role: 'assistant',
          model: 'child-model',
          content: [
            { type: 'thinking', thinking: 'read first' },
            { type: 'text', text: 'Reading the file.' },
            { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } },
          ],
        }),
        message({ role: 'toolResult', toolCallId: 'call-1', content: [{ type: 'text', text: 'export {}' }] }),
        { type: 'custom', customType: 'po.agent-settled' },
      ],
      80,
    );

    expect(text.split('\n')).toEqual([
      'Transcript (5 line(s)):',
      '',
      '[user] inspect the flow',
      '[thinking] read first',
      '[assistant] Reading the file.',
      '[tool ok] read {"path":"a.ts"}',
      '  export {}',
    ]);
  });

  it('says so when the run has nothing to show yet', () => {
    expect(formatNativeRunTranscript([], 80)).toBe('The run has no transcript entries yet.');
  });
});
