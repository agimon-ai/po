import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../../../../..');
const source = (file: string) => fs.readFileSync(path.resolve(root, file), 'utf8');

// Phase 0: observer = read-only/state sync; registry = requires provenance-verified transactional
// registration (not a trust grant); database = stateful usePoDb hooks; mutator = irreversible/stop-first;
// wiring = host/CLI/worker infrastructure or documentation. Yes includes nested request handles:
// conservatively drain before detaching when a callback can invalidate a request's dependency.
// Approval + Environment install purge and beforeBind hooks; Profile migrates (legacy stop-first);
// Wake needs single elected hook ownership. Vault and Help only follow the DB handle.
// Profile sources/secrets and MCP skills defer to E. The legacy profileActivity mutator cited as
// profileSessionRoot.ts:338 is now PROFILE_ACTIVITY_CONTRACT (set/remove), isolated in F/E.
const ledger = source('packages/core/po-core/tests/extension/followAuditLedger.tsv').trimEnd().split('\n').slice(1);

function audit(directory: string) {
  const sites: string[] = [];
  for (const file of fs.globSync('**/src/**/*.ts', {
    cwd: path.resolve(root, directory),
    exclude: ['**/node_modules/**', '**/dist/**'],
  })) {
    const name = directory + '/' + file.replaceAll(path.sep, '/');
    for (const line of source(name).split('\n')) {
      if (line.includes('function usePoDb(')) continue;
      if (
        /[.]follow(?:DeferredDestructive)?(?:<[^>]+>)?[(]|(?:usePoDb|followBoth|offerElectedHost|followOptional|followProjected)[(]|defineService[(]MCP_SKILLS_CONTRACT|= follow[(]/.test(
          line,
        )
      )
        sites.push(name + '\t' + line.trim());
    }
  }
  // Keep duplicates: a second identical attach in the same file needs its own disposition.
  const recorded = ledger
    .map((row) => row.split('\t').slice(2).join('\t'))
    .filter((site) => site.startsWith(directory + '/'));
  expect(sites.sort()).toEqual(recorded.sort());
}

it('classifies every follower and indirect registration with a handoff decision', () => {
  for (const row of ledger) expect(row).toMatch(/^(observer|registry|database|mutator|wiring)\t(yes|no)\t/);
  expect(ledger.find((row) => row.includes('PROFILE_ACTIVITY_CONTRACT'))).toMatch(/^mutator\tyes/);
  audit('packages');
  audit('layers');
});

it('pins both Wake roots registering the same removal hook before election', () => {
  const wake = 'packages/foundations/po-wake/src/';
  for (const level of ['host', 'workspace']) {
    const folder = level === 'host' ? '' : 'workspaces/';
    expect(source(wake + 'extensions/' + folder + '(backend)/root.server.ts')).toContain(
      "createWakeRoot('" + level + "')",
    );
  }
  expect(source(wake + 'services/wakeRoot/index.ts')).toMatch(
    /usePoDb\(scope, \{[\s\S]*onSessionRemoved: removeWakeSession,[\s\S]*registry.register/,
  );
});

it('pins unconditional cleanup of request state in Code Mode, Profile and Help', () => {
  const session = '/src/extensions/workspaces/sessions/(backend)/';
  for (const file of [
    'po-codemode' + session + '_lib/codemodeSession.ts',
    'po-profile' + session + '_lib/profileSessionRoot.ts',
  ]) {
    expect(source('packages/foundations/' + file)).toMatch(/return [(][)] => [{]\s*temporaryDirectory = undefined;/);
  }
  expect(source('packages/modes/po-help/src/extensions/(backend)/root.server.ts')).toMatch(
    /return [(][)] => [{]\s*improvementStore = undefined;/,
  );
});
