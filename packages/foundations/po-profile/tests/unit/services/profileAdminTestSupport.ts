import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach } from 'vitest';

import { createProfileAdmin } from '../../../src/services/profileAdmin';
import type { ProfileAdminLogRecord } from '../../../src/services/profileAdmin/type';
import type { ProfileMemoryStore } from '../../../src/services/profileMemoryStore/type';
import { createProfileSources } from '../../../src/services/profileSources';

const testPath = createNodePlatform().path;
const testInvocation: typeof PoInvocation.Service = {
  runExit: (program, options) => Effect.runPromiseExit(program, options),
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A real host profile admin over a temporary Po home with personal `rhea` and contributed `inbox`. */
export function setup(memory?: ProfileMemoryStore) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-admin-')));
  roots.push(home);
  const agents = path.join(home, '.po', 'agents');
  fs.mkdirSync(path.join(agents, 'rhea'), { recursive: true });
  fs.writeFileSync(path.join(agents, 'rhea', 'SOUL.md'), 'Keep the work small.');
  fs.mkdirSync(path.join(agents, 'listed'));
  fs.writeFileSync(path.join(agents, 'listed', 'SOUL.md'), 'Listed.');
  fs.writeFileSync(path.join(home, '.po', 'profiles.yaml'), 'profiles:\n  roots: [agents]\n');
  const sources = createProfileSources(testInvocation);
  sources.register('mail', { list: () => [{ name: 'inbox', source: 'test:inbox', files: { 'SOUL.md': 'Inbox.' } }] });
  const log: ProfileAdminLogRecord[] = [];
  const files = createNodePlatform().env(home);
  const admin = createProfileAdmin({
    path: testPath,
    fs: files,
    homeDirectory: home,
    environment: {},
    context: BACKGROUND_CONTEXT,
    signal: new AbortController().signal,
    invocation: testInvocation,
    sources: () => sources,
    activity: () => ({ sessions: () => [] }) as never,
    calendar: () => undefined,
    memory: () => memory,
    log: (record) => log.push(record),
  });
  return { admin, home, log, files, sources };
}
