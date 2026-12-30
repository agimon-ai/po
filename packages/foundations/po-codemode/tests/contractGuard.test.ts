import { expect, it, vi } from 'vitest';

import { assertCodemodeContract, type CodemodeContractOptions } from '../src/exports/testing';

const action = vi.fn();
function check(body: string, options: Partial<CodemodeContractOptions> = {}) {
  assertCodemodeContract({
    namespace: {
      name: 'demo',
      declarations: 'type Row<T> = {payload:T;next?:Row<T>}; declare const demo: { nested: { ' + body + ' } };',
      bind: () => ({ nested: { read: action } }),
    },
    run: { sessionId: 'demo', signal: new AbortController().signal, onDispose() {} },
    ...options,
  });
}

it('checks projected bindings, overloads and detached samples without calling members', () => {
  check('read(x:1): Promise<{id:string}>; read(x:2):number', {
    examples: 'await demo.nested.read(1);\n// @ts-expect-error no third variant\ndemo.nested.read(3)',
    fixtures: [{ member: 'nested.read', args: '1', result: { id: 'ok' } }],
  });
  expect(action).not.toHaveBeenCalled();
});
it.each([
  ['read():Promise<ReadonlyArray<unknown>>', 'nested.read:$[]'],
  ['read(): Missing', 'TS2304'],
  ['read():void } }; declare const demo:{ nested: { read():void', 'TS2451'],
  ['read():string; read?():number', 'TS2386'],
  ['write():void', 'missing bindings: nested.write'],
  ['', 'undeclared bindings: nested.read'],
  ['read():unknown; read(x:string):number', 'nested.read:$'],
  ['read():Promise<object[]>', 'nested.read:$[]'],
  ['read():{payload:any}', 'nested.read:$.payload'],
  ['read():Record<string,unknown>', 'nested.read:$.*'],
])('rejects %s', (body, message) => expect(() => check(body)).toThrow(message));
const exception = { member: 'nested.read', fieldPath: '$[].payload', reason: 'Provider-defined data' };
it('resolves recursive generic aliases and union branches before applying exact exceptions', () => {
  const body = 'read():Promise<(Row<unknown> | null)[]>';
  expect(() => check(body)).toThrow('nested.read:$[].payload');
  check(body, { exceptions: [exception] });
});
it('rejects stale or unjustified exceptions', () => {
  expect(() => check('read():number', { exceptions: [exception] })).toThrow('Unused exception');
  expect(() => check('read():unknown', { exceptions: [{ ...exception, fieldPath: '$', reason: ' ' }] })).toThrow(
    'Missing reason',
  );
});
it('rejects invalid consumer examples and result fields', () => {
  expect(() => check('read(x:string):void', { examples: 'demo.nested.read(1)' })).toThrow('TS2345');
  expect(() =>
    check('read():Promise<{id:string}>', { fixtures: [{ member: 'nested.read', result: { id: 1 } }] }),
  ).toThrow('TS2322');
});

it('checks each caller against its matching projected declarations', () => {
  const namespace = {
    name: 'demo',
    declarations: 'declare const demo: { read():string; write():void };',
    bind: (run: CodemodeContractOptions['run']) =>
      run.caller === 'child' ? { read: action } : { read: action, write: action },
  };
  const run = { sessionId: 'demo', signal: new AbortController().signal, onDispose() {} };
  assertCodemodeContract({ namespace, run: { ...run, caller: 'main' } });
  const child = { ...run, caller: 'child' as const };
  expect(() => assertCodemodeContract({ namespace, run: child })).toThrow('missing bindings: write');
  assertCodemodeContract({
    namespace: { ...namespace, declarations: 'declare const demo: { read():string };' },
    run: child,
  });
  expect(action).not.toHaveBeenCalled();
});

it('checks accessor fixtures without evaluating getters and rejects missing or stale paths', () => {
  const get = vi.fn(() => {
    throw new Error('not live');
  });
  const namespace = {
    name: 'browser',
    declarations: 'declare const browser: {page:{read():string}};',
    bind: () => Object.defineProperty({}, 'page', { get }),
  };
  const accessorFixtures = { page: { read: action } };
  expect(() => check('', { namespace })).toThrow('Missing accessor fixture: page');
  check('', { namespace, accessorFixtures });
  expect(() => check('', { namespace, accessorFixtures: { page: {} } })).toThrow('missing bindings: page.read');
  expect(() => check('', { namespace: { ...namespace, bind: () => accessorFixtures }, accessorFixtures })).toThrow(
    'Unused accessor fixture: page',
  );
  expect(get).not.toHaveBeenCalled();
});

it('bounds expanding method returns without skipping nested generic data', () => {
  check('read(): WorkflowSchema<string>', {
    examples: 'interface WorkflowSchema<T> { parse(): T; array(): WorkflowSchema<T[]> }',
  });
  expect(() => check('read(): Box<Box<unknown>>', { examples: 'interface Box<T> { value: T }' })).toThrow(
    'nested.read:$.value.value',
  );
});
