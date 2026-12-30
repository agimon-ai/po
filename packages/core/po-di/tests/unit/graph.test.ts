import { Effect } from 'effect';
import * as Graph from 'effect/Graph';
import { expect, it } from 'vitest';

import { DiTree, planDiGraph, diNodeId, type DiGraphNode, type DiEdgeKind } from '../../src/exports/graph';
import { DiTransactionCoordinator } from '../../src/exports/transaction';
const tree = new DiTree('t', 'h', new DiTransactionCoordinator(() => false));
tree.add('w', 'h');
tree.add('s', 'w');
tree.add('other', 'h');
const id = (name: string, scope = 'h') => diNodeId('t', scope, name);
const dep = (provider: string, kind: DiEdgeKind = 'inject') => ({ provider, kind });
const node = (nodeKey: string, scopeId = 'h', ...dependencies: DiGraphNode['dependencies']): DiGraphNode => ({
  nodeKey,
  scopeId,
  dependencies,
});

it('plans 100 sessions without loading data and releases shared prerequisites after the last use', async () => {
  const sessions = Array.from({ length: 100 }, (_, i) =>
    node(String(i), 's', dep('storage'), dep('optional', 'follow')),
  );
  const plan = planDiGraph(tree, [node('storage'), node('optional'), ...sessions]);
  const events: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const get = yield* plan.bind<string, never, never>((name, providers) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              if (name !== id('storage')) expect(providers.get(id('storage'))).toBe(id('storage'));
              events.push(name);
              return name;
            }),
            () =>
              Effect.sync(() => {
                events.push('release:' + name);
              }),
          ),
        );
        expect(plan.order).toHaveLength(102);
        expect(events).toEqual([]);
        const first = id('0', 's');
        yield* Effect.scoped(Effect.all([get(first), get(first)], { concurrency: 'unbounded' }));
        expect(events).toEqual([id('storage'), first, 'release:' + first, 'release:' + id('storage')]);
        yield* Effect.scoped(get(first));
        expect(events.slice(4)).toEqual(events.slice(0, 4));
      }),
    ),
  );
});

it('refuses blocked nodes before acquisition and retries a failed acquisition', async () => {
  const plan = planDiGraph(tree, [node('missing', 'h', dep('absent')), node('ok')]);
  let attempts = 0;
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const get = yield* plan.bind<string, string, never>(() =>
          ++attempts === 1 ? Effect.fail('retry') : Effect.succeed('ready'),
        );
        expect(yield* Effect.flip(get(id('missing')))).toBeInstanceOf(Error);
        expect(attempts).toBe(0);
        expect(yield* Effect.flip(Effect.scoped(get(id('ok'))))).toBe('retry');
        expect(yield* get(id('ok'))).toBe('ready');
      }),
    ),
  );
});
it('matches Effect SCCs and returns real closed witnesses across deterministic directed graphs', () => {
  let seed = 1;
  for (let round = 0; round < 50; round++) {
    const names = Array.from({ length: 16 }, (_, i) => String(i));
    const adjacency = names.map(() =>
      names.filter(() => {
        seed = (seed * 16807) % 2147483647;
        return seed % 9 === 0;
      }),
    );
    const graph = Graph.directed<string, null>((g) => {
      names.forEach((n) => Graph.addNode(g, n));
      adjacency.forEach((deps, i) => deps.forEach((d) => Graph.addEdge(g, i, Number(d), null)));
    });
    const expected = Graph.stronglyConnectedComponents(graph)
      .filter((ns) => ns.length > 1 || adjacency[ns[0]].includes(String(ns[0])))
      .map((ns) => ns.map((n) => id(String(n))).sort())
      .sort((a, b) => a[0].localeCompare(b[0]));
    const plan = planDiGraph(
      tree,
      names.map((n, i) => node(n, 'h', ...adjacency[i].map((d) => dep(d)))),
    );
    expect(plan.cycles.map((c) => c.members.sort()).sort((a, b) => a[0].localeCompare(b[0]))).toEqual(expected);
    for (const { path } of plan.cycles) {
      expect(path.at(-1)).toBe(path[0]);
      for (let j = 1; j < path.length; j++)
        expect(adjacency[Number(JSON.parse(path[j - 1])[2])]).toContain(JSON.parse(path[j])[2]);
    }
  }
});
it('isolates cycles, missing providers and their dependents, ignoring follow and generation services', () => {
  const plan = planDiGraph(
    tree,
    [
      node('a', 'h', dep('b')),
      node('b', 'h', dep('a')),
      node('c', 'h', dep('b')),
      node('d', 'h', dep('missing')),
      node('e', 'h', dep('d', 'follow'), dep('builtin')),
    ],
    new Set(['builtin']),
  );
  expect(plan.pending).toEqual([id('c'), id('d')]);
  expect(plan.order).toEqual([id('e')]);
  expect(plan.cycles).toHaveLength(1);
});
it('propagates across ownership and injection once, stopping at shadows and followers', () => {
  const nodes = [
    node('c', 's', dep('b')),
    node('d', 's', dep('c', 'follow')),
    node('b', 'w', dep('a', 'sharedRoot'), dep('root', 'borrowedBuild')),
    node('a'),
    node('root'),
    node('a', 'other'),
    node('shadow', 'other', dep('a')),
  ];
  const plan = planDiGraph(tree, nodes);
  expect(plan.affected([id('root'), id('a')])).toEqual({
    remount: [id('a'), id('root'), id('b', 'w'), id('c', 's')],
    notify: [id('d', 's')],
  });
  expect(plan.retire).toEqual([...plan.order].reverse());
  expect(() => planDiGraph(tree, [...nodes, node('a')])).toThrow('Duplicate');
});
it('is stack-safe on a deep path', () => {
  const nodes = Array.from({ length: 12000 }, (_, i) => node(String(i), 'h', dep(String(i + 1))));
  nodes.push(node('12000'));
  const plan = planDiGraph(tree, nodes);
  expect(plan.order.at(-1)).toBe(id('0'));
  const closure = plan.readinessClosure(id('0'), 'execution');
  expect(closure?.mandatory).toHaveLength(12001);
  expect(closure?.mandatory[0]).toBe(id('12000'));
  expect(closure?.mandatory.at(-1)).toBe(id('0'));
  expect(closure?.requiresExecution).toBe(true);
});

it('computes mandatory vs optional readiness closures without leaking follow or execution into loader mode', () => {
  const plan = planDiGraph(tree, [
    { ...node('db'), discoveryPolicy: 'before-ready' },
    { ...node('meta'), allowDegraded: true },
    node('optSub'),
    { ...node('optCache', 'h'), readiness: [{ provider: 'optSub', mode: 'execution' }] },
    node('optFollow'),
    {
      ...node('loaderTarget'),
      readiness: [{ provider: 'execOnly', mode: 'execution' }],
    },
    node('execOnly'),
    {
      ...node('svc', 'h', dep('db'), dep('optFollow', 'follow')),
      readiness: [
        { provider: 'meta', mode: 'loader', allowDegraded: true },
        { provider: 'loaderTarget', mode: 'loader' },
        { provider: 'optCache', mode: 'execution', optional: true },
        { provider: 'missingOpt', optional: true },
        { provider: 'missingReq' },
      ],
    },
  ]);

  expect(plan.discoveryPolicies.get(id('db'))).toBe('before-ready');
  expect(plan.discoveryPolicies.get(id('svc'))).toBe('none');
  expect(plan.allowDegraded.has(id('meta'))).toBe(true);
  expect(plan.readinessClosure(id('unknown'))).toBeUndefined();

  const loaderClosure = plan.readinessClosure(id('svc'), 'loader')!;
  expect(loaderClosure.requiresExecution).toBe(false);
  expect(loaderClosure.mandatory).toEqual([id('db'), id('meta'), id('loaderTarget'), id('svc')]);
  expect(loaderClosure.optional).toEqual([]);
  expect(loaderClosure.modes[id('execOnly')]).toBeUndefined();
  expect(loaderClosure.modes[id('optFollow')]).toBeUndefined();
  expect(loaderClosure.missingMandatory).toEqual([]);
  expect(loaderClosure.missingOptional).toEqual([]);

  const execClosure = plan.readinessClosure(id('svc'), 'execution')!;
  expect(execClosure.requiresExecution).toBe(true);
  expect(execClosure.mandatory).toEqual([id('db'), id('meta'), id('loaderTarget'), id('svc')]);
  expect(execClosure.optional).toEqual([id('optSub'), id('optCache')]);
  expect(execClosure.degradable).toEqual([id('meta')]);
  expect(execClosure.modes[id('db')]).toBe('execution');
  expect(execClosure.modes[id('meta')]).toBe('loader');
  expect(execClosure.modes[id('loaderTarget')]).toBe('loader');
  expect(execClosure.modes[id('execOnly')]).toBeUndefined();
  expect(execClosure.modes[id('optCache')]).toBe('execution');
  expect(execClosure.modes[id('optSub')]).toBe('execution');
  expect(execClosure.modes[id('optFollow')]).toBeUndefined();
  expect(execClosure.missingMandatory).toEqual(['missingReq']);
  expect(execClosure.missingOptional).toEqual(['missingOpt']);
});

it('separates readiness-only cycles from structural cycles and preserves invalidation order', () => {
  const plan = planDiGraph(tree, [
    { ...node('a'), readiness: [{ provider: 'b', mode: 'loader' }] },
    { ...node('b'), readiness: [{ provider: 'a', mode: 'loader' }] },
    node('base'),
    node('mid', 'h', dep('base')),
    node('top', 's', dep('mid')),
    node('watcher', 's', dep('top', 'follow')),
  ]);

  expect(plan.cycles).toEqual([]);
  expect(plan.order).toContain(id('a'));
  expect(plan.order).toContain(id('b'));
  expect(plan.readinessCycles).toHaveLength(1);
  expect(plan.readinessCycles[0].kind).toBe('readiness');
  expect(plan.readinessCycles[0].members.sort()).toEqual([id('a'), id('b')]);
  expect(plan.readinessCycles[0].path.at(-1)).toBe(plan.readinessCycles[0].path[0]);
  expect(plan.invalidationOrder([id('base')])).toEqual([id('top', 's'), id('mid'), id('base')]);
});

it('keeps structural cycle witnesses tagged as structural and ignores optional readiness cycles', () => {
  const plan = planDiGraph(tree, [
    node('x', 'h', dep('y')),
    node('y', 'h', dep('x')),
    { ...node('p'), readiness: [{ provider: 'q', optional: true }] },
    { ...node('q'), readiness: [{ provider: 'p', optional: true }] },
  ]);

  expect(plan.cycles).toHaveLength(1);
  expect(plan.cycles[0].kind).toBe('structural');
  expect(plan.readinessCycles).toHaveLength(1);
  expect(plan.readinessCycles[0].kind).toBe('readiness');
  expect(plan.readinessCycles[0].members.sort()).toEqual([id('x'), id('y')]);
});
