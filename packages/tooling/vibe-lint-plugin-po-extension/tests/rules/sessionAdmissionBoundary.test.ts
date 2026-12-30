import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, expect, it } from 'vitest';

import { recommended, rules } from '../../src/index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-admission-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const rule = rules['session-admission-boundary'];
function check(source: string, relative = 'src/services/outcomes/index.ts') {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return rule.check!(file, root);
}

it('blocks unsafe session delivery during recommended preflight', () => {
  expect(recommended.rules['session-admission-boundary']).toBe('error');
  expect(rule.preflight).toBe(true);
  expect(
    check(
      'const n = 1;\nif (n && ctx.session.started) ctx.session.admitMessage!(msg)',
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
    ),
  ).toContain('Line 2:');
});

it.each([
  ['setInterval(() => { if (session.admissionReady) drain() }, 100)', 'Do not poll'],
  ['if (agent.inspectCapabilities().ready) session.admitMessage?.(msg)', 'onAdmissionReady'],
  ['sessions.isLive(id) && session.admitMessage(msg)', 'onAdmissionReady'],
  ['agent.subscribeSelection(() => session.admitMessage(msg))', 'onAdmissionReady'],
  ["registerHook({event:'session_ready', handle: () => session.admitMessage(msg)})", 'onAdmissionReady'],
  ["defineHook({event:'session_start', handle: () => awaitSessionAdmission(session)})", 'block startup'],
  ['defineRoot(Effect.gen(function* () {yield* awaitSessionAdmission(session)}))', 'block startup'],
  ['session.onAdmissionReady?.(drain)', 'unsubscribe'],
  ['void sessions.onSessionAvailable(recover)', 'unsubscribe'],
  ['const off = sessions.onSessionAvailable(id => sessions.revive!(id))', 'automatic: true'],
  ['const off = sessions.onSessionAvailable(id => sessions.revive(id, {automatic:false}))', 'automatic: true'],
  ['return session.onAdmissionReady(() => session.admitMessage(msg))', 'stable request ID'],
  [
    "return session.onAdmissionReady(() => session.admitMessage(msg, 'steer', crypto.randomUUID()))",
    'stable request ID',
  ],
  [
    'Effect.sync(() => agent.inspectCapabilities().ready).pipe(Effect.repeat({ schedule: Schedule.spaced(100), until: (r) => r }))',
    'Do not poll',
  ],
  ['while (!ready) { if (session.admissionReady) break; yield* Effect.sleep(10); }', 'Do not poll'],
  [
    "const blocked = error instanceof Error && error.message === 'Headless dispatch is blocked until selection is coherently applied';",
    'exact message string',
  ],
  ["const blocked = error.message.includes('Headless dispatch is blocked');", 'exact message string'],
  [
    'agent.subscribeSelection(async () => { await host.awaitDispatchReady(); })',
    'Selection listeners must not await their own external readiness barrier',
  ],
  [
    'agent.subscribeSelection(() => Effect.gen(function* () { yield* awaitSessionAdmission(session); }))',
    'Selection listeners must not await their own external readiness barrier',
  ],
  ["const reloading = error instanceof Error && error.message === 'Provider is reloading';", 'exact message string'],
  ["const retry = error.message.toLowerCase().includes('is reloading. try again');", 'exact message string'],
  ["const disposed = error.message === 'The headless host is disposed';", 'exact message string'],
  ["const stale = error.message.startsWith('stale generation');", 'exact message string'],
  ['const matched = /Headless dispatch is blocked/i.test(error.message);', 'exact message string'],
  ['const matched = error.message.match(/Provider is reloading/i);', 'exact message string'],
  [
    "switch (error.message) { case 'Provider is reloading': return false; default: return true; }",
    'exact message string',
  ],
  [
    "Effect.retry({ times: 5, schedule: Schedule.spaced(100), while: (error) => error instanceof Error && error.message === 'Headless dispatch is blocked until selection is coherently applied' })",
    'exact message string',
  ],
])('rejects %s', (source, hint) => expect(check(source)).toContain(hint));

it.each([
  'if (session.started) publishTools()',
  'setInterval(() => log("session.admissionReady"), 100)',
  'setInterval(() => showStatus(sessions.isLive(id)), 100)',
  'if (sessions.isLive(id)) showStatus()',
  'const manualWake = id => sessions.revive(id)',
  'return sessions.onSessionAvailable(id => sessions.revive(id, {automatic:true}))',
  "return session.onAdmissionReady(() => session.admitMessage(msg, 'steer', row.requestId))",
  'const off = session.onAdmissionReady(drain); scope.own(off)',
  'defineRoot(Effect.forkScoped(awaitSessionAdmission(session)))',
  'const example = "session.onAdmissionReady(drain)"; // sessions.revive(id)',
  'Effect.sync(() => flushMetrics()).pipe(Effect.repeat({ schedule: Schedule.spaced(1000) }))',
  'while (retries++ < 3) { yield* Effect.sleep(50); }',
  'agent.subscribeSelection(() => Effect.forkScoped(awaitSessionAdmission(session)))',
  'if (isPoProtocolError(error, RELOADING)) { this.dispose(); return; }',
  "diagnostics.push('Coverage gap: selection is not coherently applied; inventory is unavailable.');",
  "throw new Error('Provider is reloading');",
  "// error.message === 'Provider is reloading'",
])('allows %s', (source) => expect(check(source)).toBeNull());

it('does not police fixtures outside runtime source', () => {
  expect(check('session.onAdmissionReady(drain)', 'tests/admission.test.ts')).toBeNull();
});
