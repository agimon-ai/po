import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import {
  createProfileAdminNamespace,
  createProfileObjectivesNamespace,
} from '../../src/services/profileAdminNamespace';
import { createProfileMemoryNamespace } from '../../src/services/profileMemoryNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the profile objectives discovery contract', () => {
  const namespace = createProfileObjectivesNamespace(run as never, () => 'rhea');
  assertCodemodeContract({ namespace, run, examples: 'profileObjectives.read();' });
});
it('checks the ProfileAdmin discovery contract', () => {
  const namespace = createProfileAdminNamespace(run as never);
  assertCodemodeContract({
    namespace,
    run,
    examples: `
profileAdmin.list().then(catalog => catalog.profiles.map(profile => profile.name));
profileAdmin.read('a').then(detail => detail.revisions.settings);
profileAdmin.status('a').then(status => status.sessions[0]?.nextCheckInAt);
profileAdmin.listMemory('a').then(page => page.entries[0]?.excerpt);
profileAdmin.readMemory('a', 'id').then(note => note.body);
profileAdmin.writeMemory('a', {title:'a', body:'b'}).then(note => note.revision);
`,
  });
});

it('checks the ProfileMemory discovery contract', () => {
  const namespace = createProfileMemoryNamespace(run as never);
  assertCodemodeContract({
    namespace,
    run,
    examples: `
memory.saveScript({name:'a', code:'return 1'});
memory.saveScript({name:'a', from:'a.ts'});
// @ts-expect-error exactly one source is required
memory.saveScript({name:'a'});
// @ts-expect-error ambiguous source
memory.saveScript({name:'a', code:'', from:'a.ts'});
`,
  });
});
