import { expect, it } from 'vitest';

import { actionOf, bindAction, createCatalog, type CatalogEntry } from '../src/services/fastComputerUse/catalog';
import { ownCall } from '../src/services/fastComputerUse/ownCall';

const policy = { review: true, blocked: () => false, allows: () => false };
const aliases = new Map([['e1', 'raw']]);
const field = {
  ref: 'raw',
  role: 'AXTextArea',
  label: 'Message',
  enabled: true,
  secure: false,
  focused: true,
  value: 'draft',
  actions: ['key_press', 'focus', 'type', 'set_value', 'scroll', 'select', 'perform', 'unknown', 'focus'],
  nativeActions: ['Bad', 'AXShowMenu'],
};
const screen = { snapshotId: 'sample', elements: [field] };
const option = (key: string, value?: string, expect = 'changed') => {
  const [kind, elementRef] = key.split(':') as [string, string?];
  const base = { kind, expect, ...(elementRef ? { elementRef } : {}) };
  if (value === undefined) return base;
  if (kind === 'scroll') {
    const [direction, amount] = value.split(' ');
    return { ...base, direction, amount };
  }
  const field =
    kind === 'launch'
      ? 'app'
      : kind === 'type'
        ? 'text'
        : kind === 'key_press'
          ? 'key'
          : kind === 'perform'
            ? 'action'
            : 'value';
  return { ...base, [field]: value };
};
const bind = (catalog: readonly CatalogEntry[], ...options: ReturnType<typeof option>[]) => {
  const results = options.map((action) => bindAction(catalog, action));
  const bound = results.filter((result) => typeof result !== 'string');
  return bound.length === results.length ? bound : undefined;
};

it('keeps exact bindings after observation, capability and actor input mutations', () => {
  const node = { ...field, nativeActions: [...field.nativeActions] };
  const sample = { ...screen, elements: [node] };
  const refs = new Map(aliases);
  const catalog = createCatalog(sample, refs, policy);
  node.value = 'later';
  node.nativeActions.pop();
  sample.snapshotId = 'new';
  refs.clear();
  expect(JSON.stringify(catalog)).not.toMatch(/raw|sample|unknown/);
  expect(new Set(catalog.map((entry) => entry.key)).size).toBe(catalog.length);
  const first = option('key_press:e1', 'Enter');
  const result = bind(catalog, first, option('perform:e1', 'AXShowMenu'), option('scroll:e1', 'up line'));
  first.expect = 'edited';
  expect(result).toMatchObject([
    {
      kind: 'desktop',
      expect: 'changed',
      description: expect.stringContaining('changed'),
      needsConfirmation: true,
      input: { ref: 'raw' },
      action: { text: 'draft', snapshotId: 'sample', elementRef: 'raw', key: 'Enter' },
    },
    { action: { action: 'AXShowMenu' } },
    { action: { direction: 'up', amount: 'line' } },
  ]);
  const enter = result?.[0];
  if (enter?.kind !== 'desktop') throw new Error('missing Enter');
  for (const copy of [catalog, ...catalog, enter, enter.input, enter.action]) expect(Object.isFrozen(copy)).toBe(true);
  expect(bind(catalog, first)?.[0]?.identity).toBe(enter.identity);
});

it('excludes hidden, ambiguous, unavailable and blocked controls', () => {
  for (const elements of [
    [{ ...field, ref: 'hidden' }],
    [field, field],
    [{ ...field, secure: true }],
    [{ ...field, enabled: false }],
  ])
    expect(createCatalog({ ...screen, elements }, aliases, policy).map((e) => e.key)).toEqual(['launch']);
  expect(createCatalog(screen, aliases, { ...policy, review: false })).toEqual([]);
  const catalog = createCatalog(screen, aliases, { ...policy, blocked: () => true });
  expect(catalog.map((e) => e.key)).not.toContain('focus:e1');
  expect(bind(catalog, option('type:e1', 'hello'))).toBeUndefined();
});

it('requires complete current evidence for edits and a unique focused key target', () => {
  for (const value of [undefined, 'x'.repeat(2048)])
    expect(
      createCatalog({ ...screen, elements: [{ ...field, value }] }, aliases, policy).map((e) => e.key),
    ).not.toContain('type:e1');
  for (const elements of [
    [{ ...field, focused: false }],
    [{ ...field, value: undefined }],
    [field, { ...field, ref: 'other' }],
  ])
    expect(createCatalog({ ...screen, elements }, aliases, policy).map((e) => e.key)).not.toContain('key_press:e1');
});

it('marks final steps and non-search Enter for explicit permission only', () => {
  const button = { ...field, role: 'AXButton', label: 'Send', actions: ['press'] };
  for (const allowed of [false, true]) {
    const settings = { ...policy, allows: () => allowed };
    const catalog = createCatalog({ ...screen, elements: [button] }, aliases, settings);
    expect(bind(catalog, option('press:e1'))?.[0]?.needsConfirmation).toBe(!allowed);
    if (!allowed) expect(catalog.find((e) => e.key === 'press:e1')?.description).toContain('requires confirmation');
    const keys = createCatalog(screen, aliases, settings);
    expect(
      bind(keys, option('key_press:e1', 'Enter'), option('key_press:e1', 'Tab'))?.map((o) => o.needsConfirmation),
    ).toEqual([!allowed, false]);
  }
  const search = createCatalog({ ...screen, elements: [{ ...field, label: 'Search' }] }, aliases, policy);
  expect(bind(search, option('key_press:e1', 'Enter'))?.[0]?.needsConfirmation).toBe(false);
});

it('rejects entire proposals with unoffered, missing or malformed arguments', () => {
  const catalog = createCatalog({ ...screen, elements: [{ ...field, value: '' }] }, aliases, policy);
  expect(bind(createCatalog(screen, aliases, policy), option('type:e1', 'x'))).toBeUndefined();
  for (const invalid of [
    option('focus:raw'),
    option('request_recording'),
    option('focus:e1', 'extra'),
    option('launch'),
    option('launch', '/bin/foo'),
    option('launch', 'a'.repeat(257)),
    option('launch', ' '),
    option('perform:e1', 'AXOther'),
    option('perform:e1', '2'),
    option('scroll:e1', 'up'),
    option('scroll:e1', 'up 10'),
    option('set_value:e1', '{{ secrets.KEY }}'),
    option('type:e1', 'x'.repeat(2048)),
    option('select:e1'),
    option('key_press:e1'),
    option('key_press:e1', 'Return'),
  ])
    expect(bind(catalog, option('launch', 'Notes'), invalid)).toBeUndefined();
  expect(bind(catalog, option('launch', 'Notes'), option('set_value:e1', 'b'))).toMatchObject([
    { action: { app: 'Notes' } },
    { action: { value: 'b' } },
  ]);
  expect(actionOf({ kind: 'select', ref: 'raw', text: 'blue' }, 'sample')).toEqual({
    kind: 'select',
    elementRef: 'raw',
    snapshotId: 'sample',
    value: 'blue',
  });
});

it('types into an empty field only when its whole value cannot be set, because Chrome ignores Enter after typed text', () => {
  const keys = (actions: string[], value = '') =>
    createCatalog({ ...screen, elements: [{ ...field, value, actions }] }, aliases, policy).map((entry) => entry.key);
  expect(keys(['type', 'set_value'])).toContain('set_value:e1');
  expect(keys(['type', 'set_value'])).not.toContain('type:e1');
  expect(keys(['type'])).toContain('type:e1');
  expect(keys(['type'], 'draft')).not.toContain('type:e1');
});

it('offers only a no-argument recording request preserving the opaque service handle', () => {
  const recording = { id: 'private-id' };
  const catalog = createCatalog(screen, aliases, { ...policy, review: false, recording });
  expect(Object.isFrozen(recording)).toBe(true);
  expect(catalog.map((e) => e.key)).toEqual(['request_recording']);
  expect(JSON.stringify(catalog)).not.toContain('private-id');
  expect(bind(catalog, option('request_recording', 'other'))).toBeUndefined();
  const result = bind(catalog, option('request_recording'))?.[0];
  expect(result).toMatchObject({ kind: 'recording-request', binding: { id: 'private-id' } });
  expect(result?.kind === 'recording-request' && result.binding).toBe(recording);
});

it('distinguishes selected values and keeps the observed window name', () => {
  const window = { role: 'AXWindow', ref: 'raw', label: 'Notes' };
  const catalog = createCatalog(
    { ...screen, elements: [window, { ...field, ref: 'raw.1' }] },
    new Map([['e1', 'raw.1']]),
    policy,
  );
  window.label = 'Changed';
  expect(bind(catalog, option('select:e1', 'blue'))?.[0]?.description).toContain('"blue" in "Notes"');
});

it('offers the controls of its own call only when the person names them', () => {
  const t = (_key: string, text: string) => text;
  const press = (ref: string, label: string) => ({ ...field, ref, role: 'AXButton', label, actions: ['press'] });
  const refs = new Map([
    ['e1', '7-0.1'],
    ['e2', '7-0.2'],
    ['e3', '7-0.3'],
    ['e4', '9-0.1'],
  ]);
  const elements = [
    { ref: '7-0', role: 'AXWindow', label: 'Po Test: Demo', front: true },
    press('7-0.1', 'Move Live here'),
    press('7-0.2', 'end'),
    press('7-0.3', 'New session'),
    { ref: '9-0', role: 'AXWindow', label: 'Zoom' },
    // Another app may use the same word for something else.
    press('9-0.1', 'mute'),
  ];
  const offered = (said: string) =>
    createCatalog({ ...screen, elements }, refs, { ...policy, ownCall: ownCall(t, said) })
      .map((entry) => entry.key)
      .filter((key) => key.startsWith('press'));
  expect(offered('open the demo session')).toEqual(['press:e3', 'press:e4']);
  expect(offered('scroll to the end')).toEqual(['press:e3', 'press:e4']);
  expect(offered('please click move live here')).toEqual(['press:e1', 'press:e3', 'press:e4']);
});

it('offers the open apps as a way back, and words that are still being said may go to those only', () => {
  const desktop = { ...screen, openApps: ['Notes', 'Po Test'] };
  const all = createCatalog(desktop, aliases, policy);
  expect(all.find(({ key }) => key === 'launch')?.description).toBe(
    'launch app: app name or bundle ID; open now: "Notes", "Po Test"',
  );
  expect(bind(all, option('launch', 'Mail'))).toHaveLength(1);
  const early = createCatalog(desktop, aliases, { ...policy, showOnly: true });
  expect(early.find(({ key }) => key === 'launch')?.description).toBe('launch app: open now: "Notes", "Po Test"');
  expect(bind(early, option('launch', 'po test'))).toMatchObject([{ action: { kind: 'launch', app: 'po test' } }]);
  expect(bind(early, option('launch', 'Mail'))).toBeUndefined();
  expect(createCatalog(screen, aliases, { ...policy, showOnly: true }).map(({ key }) => key)).not.toContain('launch');
});
