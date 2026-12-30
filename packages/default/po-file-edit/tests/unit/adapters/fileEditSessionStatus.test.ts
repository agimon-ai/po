import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Logger, References } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EditTracker } from '../../../src/services/editTracker';
import { FileEditPaths } from '../../../src/services/fileEditPaths/sync';
import { createFileEditSession, type FileEditSessionContext } from '../../../src/services/fileEditSession';
import { createFileEditStorage } from '../../../src/services/fileEditStorage';
import { STATE_MAX_AGE_MS } from '../../../src/services/sessionStateSweep/sync';
import { NodeSnapshotStoreAdapter } from '../../../src/services/snapshotStore/sync';
import { TimelineStore } from '../../../src/services/timelineStore/sync';
import { filesStatusKey } from '../../../src/types/webFiles';

const nodePlatform = createNodePlatform();
const nativePath = nodePlatform.path;
const nodeEnv = nodePlatform.env(process.cwd());

const sink = {
  recordEvent: vi.fn(async (_name: string, _attributes?: Record<string, unknown>) => {}),
};
let loggerCompletion: Promise<void> | undefined;
const logger = Logger.make(({ message, fiber }) => {
  if (Array.isArray(message) && typeof message[0] === 'string') {
    loggerCompletion = sink.recordEvent(message[0], fiber.getRef(References.CurrentLogAnnotations));
  }
});

/**
 * The activity group's frame, not its rows.
 *
 * A cockpit drives this server plugin and never the Pi runtime, so the channel
 * the plugin already published reached a dock that had no group to render it in.
 * These assertions are about the status that decides whether the group exists.
 */
describe('the file-edit server activity', () => {
  let cwd: string;
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-file-edit-status-'));
    cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd);
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function session(environment = { ...process.env }) {
    const setStatus = vi.fn();
    const publish = vi.fn();
    const executionContext = {
      sessionId: 'file-edit-status-test',
      cwd,
      environment,
      client: { notify: vi.fn(), request: vi.fn(), setStatus },
    } as unknown as PoHeadlessExecutionContext;
    const context = {
      invocation: {
        runExit: (program) =>
          Effect.runPromiseExit(
            program.pipe(
              Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
              Effect.provideService(References.MinimumLogLevel, 'Debug'),
              // Simulate an invocation that has not settled yet, not an owned exporter.
              Effect.tap(() =>
                Effect.promise(async () => {
                  await loggerCompletion;
                }),
              ),
            ),
          ),
      } satisfies NonNullable<FileEditSessionContext['invocation']>,
      agent: { context: executionContext },
      host: { context: { ...executionContext, directEvents: { publish } } },
    } as unknown as FileEditSessionContext;
    const plugin = createFileEditSession(
      context,
      createNodePlatform().env(cwd),
      createFileEditStorage(nativePath, nodeEnv, undefined, {
        shell: nodeEnv,
        guardedFiles: nodePlatform.guardedFiles,
      }),
    );
    const dispose = () => plugin.onDispose();
    return { plugin, executionContext, setStatus, publish, dispose };
  }

  it('logs only calls admitted by the edit tracker, including exec', async () => {
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    const start = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_start')!;
    const end = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_end')!;
    try {
      for (const [id, toolName, args] of [
        ['read', 'read', { path: 'a' }],
        ['invalid', 'write', {}],
        ['write', 'write', { path: 'a' }],
        ['exec', 'exec', {}],
      ] as const) {
        await start.handle({ toolCallId: id, toolName, args }, test.executionContext);
        await end.handle({ toolCallId: id, toolName }, test.executionContext);
      }
      await end.handle({ toolCallId: 'unmatched', toolName: 'bash' }, test.executionContext);
      const edits = sink.recordEvent.mock.calls.filter(([name]) => name.startsWith('po_file_edit.edit_'));
      expect(edits.map(([name, attributes]) => [name, attributes?.['tool.name']])).toEqual([
        ['po_file_edit.edit_started', 'write'],
        ['po_file_edit.edit_finished', 'write'],
        ['po_file_edit.edit_started', 'exec'],
        ['po_file_edit.edit_finished', 'exec'],
      ]);
    } finally {
      await stop();
      await test.dispose();
    }
  });

  it('publishes the status on start and clears it when the activity stops', async () => {
    const test = session();
    const activity = test.plugin.activities?.[0];
    if (!activity) throw new Error('The file-edit activity was not registered');

    const stop = await activity.start(test.executionContext);

    // Empty, not absent: the group declares hideWhenEmpty, so a session that has
    // edited nothing reports a key with no content and stays hidden.
    expect(test.setStatus).toHaveBeenCalledWith(filesStatusKey, '');
    expect(test.publish).toHaveBeenCalled();

    await stop();
    await test.dispose();
    expect(test.setStatus).toHaveBeenLastCalledWith(filesStatusKey, undefined);
  });
  it('loads ignore rules through the filesystem service before tracking', async () => {
    fs.writeFileSync(path.join(cwd, '.poignore'), '*.log\n');
    const reset = vi.spyOn(EditTracker.prototype, 'reset');
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    const options = reset.mock.calls.find(([options]) => options?.isIgnored)?.[0];
    expect(options?.isIgnored?.(path.join(cwd, 'ignored.log'))).toBe(true);
    expect(options?.isIgnored?.(path.join(cwd, 'kept.ts'))).toBe(false);
    await stop();
    await test.dispose();
  });
  it('shares initialization between concurrent starts', async () => {
    const paths = vi.spyOn(FileEditPaths.prototype, 'timelinePath');
    const test = session();
    const activity = test.plugin.activities![0]!;
    const [first, second] = await Promise.all([
      activity.start(test.executionContext),
      activity.start(test.executionContext),
    ]);
    expect(paths).toHaveBeenCalledTimes(2); // Timeline plus the snapshot name derived from it.
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.timeline_started')).toHaveLength(1);
    await first();
    await second();
    await test.dispose();
  });
  it('drains an admitted start before clearing, rejects later hooks and shuts down once', async () => {
    let finish!: () => void;
    const start = vi.spyOn(EditTracker.prototype, 'start').mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => resolve(true);
        }),
    );
    const flush = vi.spyOn(EditTracker.prototype, 'flush');
    const clear = vi.spyOn(TimelineStore.prototype, 'clear');
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    const tracking = test.plugin
      .hooks!.find((hook) => hook.event === 'tool_execution_start')!
      .handle({ toolCallId: 'pending', toolName: 'write', args: { path: 'a' } }, test.executionContext);
    const stopping = test.dispose();
    await Promise.resolve();
    expect(clear).not.toHaveBeenCalled();
    await test.plugin
      .hooks!.find((hook) => hook.event === 'tool_execution_start')!
      .handle({ toolCallId: 'late', toolName: 'write', args: {} }, test.executionContext);
    expect(start).toHaveBeenCalledOnce();
    finish();
    await tracking;
    await stopping;
    await stop();
    expect(flush).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
    await test.dispose();
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.timeline_finished')).toHaveLength(1);
    expect(sink.recordEvent).not.toHaveBeenCalledWith('po_file_edit.edit_started', expect.anything());
  });
  it('drains delayed telemetry startup before disposing and keeps shutdown idempotent', async () => {
    let ready!: () => void;
    sink.recordEvent.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          ready = resolve;
        }),
    );
    const test = session();
    const starting = test.plugin.activities![0]!.start(test.executionContext);
    const stopping = test.dispose();
    await Promise.resolve();
    expect(sink.recordEvent).not.toHaveBeenCalledWith('po_file_edit.timeline_finished', expect.anything());
    await vi.waitFor(() => expect(ready).toBeTypeOf('function'));
    ready();
    const stop = await starting;
    await stopping;
    await stop();
    expect(sink.recordEvent.mock.calls.filter(([name]) => name === 'po_file_edit.timeline_finished')).toHaveLength(1);
  });
  it('removes abandoned old state but preserves recent state and its own resumed timeline', async () => {
    const paths = new FileEditPaths(nativePath, nodeEnv, process.env);
    const own = await paths.timelinePath(cwd, 'file-edit-status-test');
    const old = path.join(paths.stateDirectory(), 'abandoned.jsonl');
    const recent = path.join(paths.stateDirectory(), 'recent.jsonl');
    for (const target of [own, old, recent]) fs.writeFileSync(target, '');
    const expired = new Date(Date.now() - STATE_MAX_AGE_MS - 10000);
    fs.utimesSync(own, expired, expired);
    fs.utimesSync(old, expired, expired);
    fs.mkdirSync(old.replace('.jsonl', '.blobs'));
    fs.utimesSync(old.replace('.jsonl', '.blobs'), expired, expired);
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false));
    expect(fs.existsSync(old.replace('.jsonl', '.blobs'))).toBe(false);
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(recent)).toBe(true);
    await stop();
    await test.dispose();
  });
  it('does not clear the shared parent timeline on child disposal and rejects another session hooks', async () => {
    vi.stubEnv('PI_SUBAGENT_CHILD', '1');
    vi.stubEnv('PI_SUBAGENT_PARENT_SESSION', 'parent');
    const clear = vi.spyOn(TimelineStore.prototype, 'clear');
    const start = vi.spyOn(EditTracker.prototype, 'start');
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    await test.plugin
      .hooks!.find((hook) => hook.event === 'tool_execution_start')!
      .handle({ toolCallId: 'foreign', toolName: 'write', args: {} }, { ...test.executionContext, sessionId: 'other' });
    expect(start).not.toHaveBeenCalled();
    await stop();
    await test.dispose();
    expect(clear).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'uses captured host ownership when child host is %s and execution disagrees',
    async (childHost) => {
      const environment = {
        HOME: root,
        PI_CODING_AGENT_DIR: path.join(root, 'agent'),
        PI_SUBAGENT_CHILD: childHost ? '1' : undefined,
        PI_SUBAGENT_PARENT_SESSION: 'parent',
      };
      const test = session(environment);
      const execution = {
        ...test.executionContext,
        environment: { ...environment, PI_SUBAGENT_CHILD: childHost ? undefined : '1' },
      };
      // Later host mutations cannot move storage or change deletion ownership.
      environment.PI_SUBAGENT_CHILD = childHost ? undefined : '1';
      environment.PI_CODING_AGENT_DIR = path.join(root, 'foreign-agent');
      const stop = await test.plugin.activities![0]!.start(execution);
      const start = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_start')!;
      const end = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_end')!;
      await start.handle({ toolCallId: 'review', toolName: 'write', args: { path: 'review.txt' } }, execution);
      fs.writeFileSync(path.join(cwd, 'review.txt'), 'durable review');
      await end.handle({ toolCallId: 'review', toolName: 'write', isError: false }, execution);
      const storage = new FileEditPaths(nativePath, nodeEnv, {
        ...execution.environment,
        PI_SUBAGENT_CHILD: childHost ? '1' : undefined,
      });
      const key = storage.sessionKey(execution.sessionId);
      const timelinePath = await storage.timelinePath(cwd, key);
      const snapshotsPath = await storage.snapshotsPath(cwd, key);
      const timeline = new TimelineStore(nodeEnv);
      timeline.initialize(timelinePath);
      const snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
      snapshots.initialize(snapshotsPath);
      const versions = await timeline.versions(path.join(cwd, 'review.txt'));
      expect(versions).toHaveLength(1);
      const preserved = fs.readFileSync(timelinePath, 'utf8');
      await start.handle(
        { toolCallId: 'foreign', toolName: 'write', args: { path: 'review.txt' } },
        { ...execution, sessionId: 'foreign' },
      );
      await end.handle(
        { toolCallId: 'foreign', toolName: 'write', isError: false },
        { ...execution, sessionId: 'foreign' },
      );
      await stop();
      expect(fs.readFileSync(timelinePath, 'utf8')).toBe(preserved);
      const restartedStop = await test.plugin.activities![0]!.start(execution);
      expect(test.setStatus).toHaveBeenLastCalledWith(filesStatusKey, '1 file');
      await restartedStop();
      await test.dispose();
      if (childHost) {
        expect(fs.readFileSync(timelinePath, 'utf8')).toBe(preserved);
        expect(await snapshots.read(versions[0]!.after!)).toBe('durable review');
      } else {
        expect(fs.existsSync(timelinePath)).toBe(false);
        expect(fs.existsSync(snapshotsPath)).toBe(false);
      }
    },
  );
  it('retains review data across activity selection stops and restarts without a second startup owner', async () => {
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    const start = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_start')!;
    const end = test.plugin.hooks!.find((hook) => hook.event === 'tool_execution_end')!;
    await start.handle({ toolCallId: 'first', toolName: 'write', args: { path: 'review.txt' } }, test.executionContext);
    fs.writeFileSync(path.join(cwd, 'review.txt'), 'first');
    await end.handle({ toolCallId: 'first', toolName: 'write', isError: false }, test.executionContext);
    const paths = new FileEditPaths(nativePath, nodeEnv, test.executionContext.environment);
    const timelinePath = await paths.timelinePath(cwd, test.executionContext.sessionId);
    await stop();
    expect(fs.existsSync(timelinePath)).toBe(true);
    const restartedStop = await test.plugin.activities![0]!.start(test.executionContext);
    expect(sink.recordEvent.mock.calls.filter((call) => call[0] === 'po_file_edit.timeline_started')).toHaveLength(1);
    expect(test.setStatus).toHaveBeenLastCalledWith(filesStatusKey, '1 file');
    await stop();
    expect(test.setStatus).toHaveBeenLastCalledWith(filesStatusKey, '1 file');
    await restartedStop();
    await test.dispose();
    expect(fs.existsSync(timelinePath)).toBe(false);
  });
  it('captures each admitted environment independently of later process-global changes', async () => {
    const environmentA = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent-a') };
    const environmentB = { HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent-b') };
    const a = session(environmentA);
    const b = session(environmentB);
    const stopA = await a.plugin.activities![0]!.start(a.executionContext);
    const stopB = await b.plugin.activities![0]!.start(b.executionContext);
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'unrelated-agent'));
    const start = a.plugin.hooks!.find((hook) => hook.event === 'tool_execution_start')!;
    const end = a.plugin.hooks!.find((hook) => hook.event === 'tool_execution_end')!;
    await start.handle({ toolCallId: 'a', toolName: 'write', args: { path: 'a.txt' } }, a.executionContext);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'only a');
    await end.handle({ toolCallId: 'a', toolName: 'write', isError: false }, a.executionContext);
    const pathA = await new FileEditPaths(nativePath, nodeEnv, environmentA).timelinePath(
      cwd,
      a.executionContext.sessionId,
    );
    const pathB = await new FileEditPaths(nativePath, nodeEnv, environmentB).timelinePath(
      cwd,
      b.executionContext.sessionId,
    );
    const timelineB = new TimelineStore(nodeEnv);
    timelineB.initialize(pathB);
    expect(await timelineB.list()).toEqual([]);
    expect(fs.existsSync(pathA)).toBe(true);
    await stopB();
    await b.dispose();
    expect(fs.existsSync(pathA)).toBe(true);
    await stopA();
    await a.dispose();
    expect(fs.existsSync(pathA)).toBe(false);
  });
  it('captures outside files around awaited calls and preserves successive versions', async () => {
    const test = session();
    const stop = await test.plugin.activities![0]!.start(test.executionContext);
    try {
      const start = test.plugin.hooks?.find((hook) => hook.event === 'tool_execution_start');
      const end = test.plugin.hooks?.find((hook) => hook.event === 'tool_execution_end');
      expect(start).toBeDefined();
      expect(end).toBeDefined();
      const filePath = path.join(root, 'outside.md');
      for (const [id, content, isError] of [
        ['first', 'one\n', false],
        ['second', 'two\n', false],
        ['noop', 'two\n', false],
        ['failed', 'ignored\n', true],
      ] as const) {
        await start!.handle(
          { toolCallId: id, toolName: 'write', args: { path: filePath, content } },
          test.executionContext,
        );
        if (!isError) fs.writeFileSync(filePath, content);
        await end!.handle({ toolCallId: id, toolName: 'write', isError }, test.executionContext);
      }
      const paths = new FileEditPaths(nativePath, nodeEnv, process.env);
      const timeline = new TimelineStore(nodeEnv);
      timeline.initialize(await paths.timelinePath(cwd, test.executionContext.sessionId));
      const snapshots = new NodeSnapshotStoreAdapter(nativePath, nodeEnv);
      snapshots.initialize(await paths.snapshotsPath(cwd, test.executionContext.sessionId));
      const versions = await timeline.versions(filePath);
      expect(versions).toHaveLength(2);
      expect(versions[0]).toMatchObject({ origin: 'tool', tool: 'write', created: true });
      expect(await snapshots.read(versions[0]!.after!)).toBe('one\n');
      expect(await snapshots.read(versions[1]!.before!)).toBe('one\n');
      expect(await snapshots.read(versions[1]!.after!)).toBe('two\n');
      expect(test.publish).toHaveBeenLastCalledWith(expect.any(String), test.executionContext.sessionId, {
        items: [expect.objectContaining({ path: filePath, tool: 'write', count: 2 })],
      });
    } finally {
      await stop();
      await test.dispose();
    }
  });
});
