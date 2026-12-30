import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import type { ManagedProfile } from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { listManagementCatalog, readManagementProfile } from '../../../src/services/profileManagement';
import type { ManagementInput } from '../../../src/services/profileManagement/type';

// This Node fixture uses the package export directly, outside Vitest's coverage resolver.
const { createNodePlatform } = createRequire(import.meta.url)(
  '@agimon-ai/po-host-node',
) as typeof import('@agimon-ai/po-host-node');

const OUTSIDE = 'outside-SENTINEL';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

/** A profile the loader accepted earlier, whose files have since changed under it. */
function setup(prepare: (personaDirectory: string, outside: string) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-management-service-')));
  roots.push(root);
  const poHome = path.join(root, 'home', '.po');
  const personaDirectory = path.join(poHome, 'agents', 'drift');
  const outside = path.join(root, 'outside.txt');
  write(outside, OUTSIDE);
  write(path.join(personaDirectory, 'AGENTS.md'), 'Inside.');
  prepare(personaDirectory, outside);
  const personalFile = path.join(poHome, 'profiles.yaml');
  const managed: ManagedProfile = {
    profile: { name: 'drift', persona: 'agents/drift', personaRoot: poHome, env: {} },
    origin: { layer: 'personal', kind: 'discovered', declaringFile: personalFile },
  };
  const input: ManagementInput = {
    path: createNodePlatform().path,
    fs: createNodePlatform().env(root),
    context: BACKGROUND_CONTEXT,
    managed: { personalFile, profiles: [managed], layerDefaults: {} },
    sources: undefined,
    scope: {},
    signal: new AbortController().signal,
    invocation: { runExit: Effect.runPromiseExit },
  };
  return input;
}

describe('management inspection', () => {
  it('offers no edits and shows no text for a persona file that now links outside its directory', async () => {
    const input = setup((directory, outside) => fs.symlinkSync(outside, path.join(directory, 'SOUL.md')));

    const catalog = await listManagementCatalog(input);
    const detail = await readManagementProfile(input, 'drift');

    expect(catalog.profiles[0]).toMatchObject({ name: 'drift', editableSections: [], readOnlyReason: 'unsupported' });
    expect(detail).toMatchObject({ editableSections: [], readOnlyReason: 'unsupported', persona: [], revisions: {} });
    expect(JSON.stringify([catalog, detail])).not.toContain(OUTSIDE);
  });

  it('keeps identity and persona editable but not settings when the sidecar links outside its directory', async () => {
    const input = setup((directory, outside) => {
      write(path.join(directory, 'SOUL.md'), 'Soul.');
      fs.symlinkSync(outside, path.join(directory, 'profile.yaml'));
    });

    const detail = await readManagementProfile(input, 'drift');

    expect(detail?.editableSections).toEqual(['identity', 'persona', 'playbook']);
    expect(detail?.revisions).not.toHaveProperty('settings');
    expect(JSON.stringify(detail)).not.toContain(OUTSIDE);
  });

  it('keeps identity editable and settings supported when the sidecar is a directory entry that does not exist', async () => {
    const input = setup(() => undefined);

    const detail = await readManagementProfile(input, 'drift');

    expect(detail?.editableSections).toEqual(['identity', 'playbook', 'settings']);
    expect(detail?.revisions).toEqual({ identity: 'absent', playbook: expect.any(String), settings: 'absent' });
  });

  it('answers undefined for a name the catalog does not hold', async () => {
    expect(
      await readManagementProfile(
        setup(() => undefined),
        'ghost',
      ),
    ).toBeUndefined();
  });

  it('reads the personal profiles.yaml revision only when asked, and as the absent sentinel when it does not exist', async () => {
    const input = setup(() => undefined);

    expect((await listManagementCatalog(input)).defaultRevision).toBeUndefined();
    expect((await listManagementCatalog({ ...input, includeDefaultRevision: true })).defaultRevision).toBe('absent');
  });
});
