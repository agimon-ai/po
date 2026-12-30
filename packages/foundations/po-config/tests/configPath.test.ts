import native from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  createHostConfigService,
  createWorkspaceConfigService,
  resolvePlanningPlansDirectory,
} from '../src/services/config';
import { projectHarnessEnvironment, readHarnessState } from '../src/services/harnessState';
import { poConfigCandidates } from '../src/services/layeredConfig/core';
import { piConfigPaths } from '../src/services/piConfig/core';
import { isLocalPackageSpecifier } from '../src/services/presetConfig/core';

const edge = Effect.runSync(Effect.provide(Path.Path, Path.layer));
const windows = Path.make({ ...edge, ...native.win32 });

describe.each([
  {
    name: 'Windows',
    path: windows,
    reference: native.win32,
    home: 'C:\\Users\\Ada',
    root: '\\\\host\\share\\checkout',
  },
  { name: 'edge', path: edge, reference: native.posix, home: '/home/ada', root: '/workspace/repo' },
])('$name config paths', ({ path, reference, home, root }) => {
  it('uses the admitted dialect for host, workspace, planning and layered files', () => {
    const homePo = reference.join(home, 'custom');
    const options = {
      path,
      fs: createNodePlatform().env('/'),
      homeDirectory: home,
      environment: { PO_HOME: homePo, PO_ENVIRONMENT: 'local' },
    };
    expect(createHostConfigService(options).path).toBe(reference.join(homePo, 'config.yaml'));
    expect(createWorkspaceConfigService({ ...options, workspaceRoot: root }).path).toBe(
      reference.join(root, '.po', 'local', 'config.yaml'),
    );
    expect(
      poConfigCandidates('profiles.yaml', root, home, options.environment, path).map(({ filePath }) => filePath),
    ).toEqual([reference.join(homePo, 'profiles.yaml'), reference.join(root, '.po', 'profiles.yaml')]);
    expect(resolvePlanningPlansDirectory('../plans', root, home, path)).toBe(reference.resolve(root, '../plans'));
    expect(piConfigPaths(root, home, undefined, path).canonicalProject).toBe(
      reference.join(root, '.pi', 'settings.json'),
    );
    expect(isLocalPackageSpecifier('C:\\plugins\\demo', path)).toBe(reference.isAbsolute('C:\\plugins\\demo'));
  });

  it('round-trips native path lists without splitting drive letters', () => {
    const skillDirectories = [home, root];
    const environment = projectHarnessEnvironment({ skillDirectories }, {}, path);
    expect(environment.PO_SKILL_DIRS).toBe(skillDirectories.join(reference.delimiter));
    expect(readHarnessState(environment, undefined, path).skillDirectories).toEqual(skillDirectories);
  });
});
