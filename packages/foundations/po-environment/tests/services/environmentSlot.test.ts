import { expect, it } from 'vitest';

import { matchesSetting } from '../../src/extensions/(frontend)/setting/_components/environmentRows';
import {
  isEnvironmentSlot,
  profileKey,
  readDetails,
  settingInput,
} from '../../src/extensions/(frontend)/setting/_components/useEnvironmentSettings';
import { parseVariables } from '../../src/extensions/(frontend)/setting/_components/variableImport';

const slot = {
  environmentId: 'default',
  query: '',
  onQueryChange: () => undefined,
  onViewChange: () => undefined,
  canManage: false,
  request: async () => Response.json({}),
  requestWithStepUp: async () => Response.json({}),
  onSelectEnvironment: () => undefined,
};

it('requires the Vault owner gate and sealed transports', () => {
  expect(isEnvironmentSlot(slot)).toBe(true);
  expect(isEnvironmentSlot({ ...slot, query: null })).toBe(false);
  expect(isEnvironmentSlot({ ...slot, onViewChange: null })).toBe(false);
  expect(isEnvironmentSlot({ ...slot, canManage: undefined })).toBe(false);
  expect(isEnvironmentSlot({ ...slot, requestWithStepUp: null })).toBe(false);
  expect(isEnvironmentSlot({ sessionId: 'test' })).toBe(false);
});

it('accepts native and legacy slots and all Explorer sections with optional counts', () => {
  expect(isEnvironmentSlot({ ...slot, explorer: undefined })).toBe(true);
  for (const section of ['secrets', 'variables', 'settings', 'access']) {
    const explorer = { section, onSectionChange: () => undefined };
    expect(isEnvironmentSlot({ ...slot, explorer })).toBe(true);
    expect(isEnvironmentSlot({ ...slot, explorer: { ...explorer, busy: true } })).toBe(true);
    for (const secretCount of [0, 3]) {
      expect(isEnvironmentSlot({ ...slot, explorer: { ...explorer, secretCount } })).toBe(true);
    }
  }
});

it('rejects malformed Explorer state without bypassing the owner gate', () => {
  const valid = { section: 'secrets', onSectionChange: () => undefined };
  expect(isEnvironmentSlot({ ...slot, explorer: valid, canManage: undefined })).toBe(false);
  for (const explorer of [
    null,
    false,
    0,
    'secrets',
    {},
    { section: 'settings' },
    { ...valid, onSectionChange: true },
    { ...valid, busy: 1 },
  ]) {
    expect(isEnvironmentSlot({ ...slot, explorer })).toBe(false);
  }
  for (const section of [undefined, null, 'other', ['access']]) {
    expect(isEnvironmentSlot({ ...slot, explorer: { ...valid, section } })).toBe(false);
  }
  for (const secretCount of [null, '1', false, -1, 0.5, NaN, Infinity]) {
    expect(isEnvironmentSlot({ ...slot, explorer: { ...valid, secretCount } })).toBe(false);
  }
});

it('previews a bounded key and keeps falsy values distinct from reset', () => {
  expect(profileKey(' QA / Team ')).toBe('qa-team');
  expect(profileKey('x'.repeat(50))).toHaveLength(32);
  expect(settingInput('string', '')).toBe('');
  expect(settingInput('boolean', 'false')).toBe(false);
  expect(settingInput('number', '0')).toBe(0);
  expect(settingInput('number', ' ')).toBeUndefined();
  expect(settingInput('boolean', '0')).toBeUndefined();
});
it('reads fallback separately and only exposes active unexpired target grants', async () => {
  const id = 'work/1';
  const grant = { targetId: id, state: 'active', revision: 7, expiresAt: Date.now() + 60000 };
  const paths: string[] = [];
  const data = await readDetails(
    async (path) => {
      paths.push(path);
      if (path.endsWith('/grants'))
        return Response.json({
          grants: [grant, { ...grant, state: 'pending' }, { ...grant, expiresAt: 0 }, { ...grant, targetId: 'other' }],
        });
      return Response.json({
        settings: [path.endsWith('/default') ? { value: true, revision: 8 } : { value: false, revision: 3 }],
      });
    },
    id,
    api.host,
  );
  expect(paths).toEqual([
    '/api/plugins/environment/settings/work%2F1',
    '/api/plugins/environment/settings/default',
    '/api/plugins/environment/grants',
  ]);
  expect(data.settings).toEqual([{ value: false, revision: 3 }]);
  expect(data.defaults).toEqual([{ value: true, revision: 8 }]);
  expect(data.grants).toEqual([grant]);
});
it('does not present a refused read as empty access', async () => {
  await expect(readDetails(async () => new Response(null, { status: 403 }), 'default', api.host)).rejects.toThrow(
    'Environment request failed',
  );
});
import { api } from '../../generated/client';

it('searches declared names and plugin identifiers, not values', () => {
  const setting = { key: 'region-id', label: 'Location', caller: 'Reports', value: 'Sydney' };
  for (const query of ['region', ' LOCATION ', 'reports', '']) expect(matchesSetting(setting, query)).toBe(true);
  expect(matchesSetting(setting, 'Sydney')).toBe(false);
});

it('loads variables only for the selected environment without default fallback or grants', async () => {
  const paths: string[] = [];
  const snapshot = { revision: 3, variables: [{ name: 'DEBUG', value: 'true' }] };
  const data = await readDetails(
    async (path) => {
      paths.push(path);
      return Response.json(snapshot);
    },
    'prod/1',
    api.host,
    'variables',
  );
  expect(data.variables).toEqual(snapshot);
  expect(paths).toEqual(['/api/plugins/environment/variables/prod%2F1']);
});

it('previews a literal .env merge and preserves unrelated variables', () => {
  const current = [
    { name: 'X', value: 'old' },
    { name: 'Y', value: 'unchanged' },
  ];
  const result = parseVariables(
    `# example
export x="a#=b" # note
NODE_ENV=development
EMPTY=
TEXT='$(echo example)'
`,
    current,
  );
  const preview = [
    { name: 'x', value: 'a#=b' },
    { name: 'NODE_ENV', value: 'development' },
    { name: 'EMPTY', value: '' },
    { name: 'TEXT', value: '$(echo example)' },
  ];
  expect(result).toEqual({ preview, variables: [preview[0], current[1], ...preview.slice(1)] });
  expect(current[0]?.value).toBe('old');
});

it('rejects a whole import on malformed, duplicate, protected or excessive input', () => {
  for (const line of [
    'NOT A PAIR',
    'OTHER="unfinished',
    'test=x',
    'Path=x',
    'NODE_OPTIONS=x',
    'API_KEY=x',
    'A=' + 'x'.repeat(8193),
  ]) {
    expect(parseVariables('TEST=ok\r\n' + line, [])).toMatchObject({ line: 2 });
  }
  expect(parseVariables(Array.from({ length: 4 }, (_, i) => 'X' + i + '=' + 'é'.repeat(8192)).join('\n'), [])).toEqual({
    issue: 'size',
  });
});
