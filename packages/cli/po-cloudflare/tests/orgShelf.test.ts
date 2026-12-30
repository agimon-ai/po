/// <reference types="@cloudflare/workers-types" />
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { orgShelfController, orgShelfMutations, orgStorageApply } from '../src/composition/orgShelf';
import type { R2Mutations } from '../src/composition/r2FileStore';

const prefix = 'v2/orgs/acme/shared/shelf/';
const key = prefix + 'a';
const peer = prefix + 'b';
const result = {
  key,
  version: 'v',
  etag: 'tag',
  uploaded: new Date(42),
  size: 3,
  customMetadata: { opId: 'original' },
};
const options = { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: result.customMetadata };
const lengths: number[] = [];
beforeEach(() => {
  lengths.length = 0;
  vi.stubGlobal(
    'FixedLengthStream',
    class extends TransformStream {
      constructor(size: number) {
        super();
        lengths.push(size);
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const mutations = {
    put: vi.fn<R2Mutations['put']>(),
    delete: vi.fn<R2Mutations['delete']>().mockResolvedValue(undefined),
    hidden: vi.fn<R2Mutations['hidden']>(),
  };
  const shelf = orgShelfController(mutations, [prefix, 'v2/orgs/acme/shared/scaffolds/']);
  const proxy = orgShelfMutations(
    {
      orgShelfPut(org, ...args) {
        expect(org).toBe('acme');
        return shelf.put(...args);
      },
      orgShelfDelete(org, ...args) {
        expect(org).toBe('acme');
        return shelf.delete(...args);
      },
      orgShelfHidden(org, k) {
        expect(org).toBe('acme');
        return shelf.hidden(k);
      },
    },
    'acme',
  );
  return { mutations, proxy };
}

it('streams bytes and streams with known length, conditional options, opId and serializable receipts', async () => {
  const { mutations, proxy } = setup();
  mutations.put.mockImplementation(async (_, body) => {
    if (!(body instanceof ReadableStream)) throw new Error('Expected stream');
    expect(await new Response(body).text()).toBe('abc');
    return { ...result, writeHttpMetadata() {} };
  });
  for (const body of [new TextEncoder().encode('abc'), new Response('abc').body!]) {
    const receipt = await proxy.put(key, body, 3, options, peer);
    expect(structuredClone(receipt)).toEqual(result);
    expect(mutations.put).toHaveBeenCalledWith(key, expect.any(ReadableStream), 3, options, peer);
  }
  expect(lengths).toEqual([3, 3]);
});

it('cancels an unread stream on conditional miss or rejection', async () => {
  const { mutations, proxy } = setup();
  mutations.put.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('busy'));
  const cancel = vi.fn();
  await expect(proxy.put(key, new ReadableStream({ cancel }), 3)).resolves.toBeNull();
  await expect(proxy.put(key, new ReadableStream({ cancel }), 3)).rejects.toThrow('busy');
  expect(cancel).toHaveBeenCalledTimes(2);
});

it('forwards version pins and async hidden state, including directory markers', async () => {
  const { mutations, proxy } = setup();
  mutations.hidden.mockResolvedValue(true);
  await proxy.delete(key, 'v', peer);
  expect(mutations.delete).toHaveBeenCalledWith(key, 'v', peer);
  expect(await proxy.hidden(peer + '/')).toBe(true);
  expect(await proxy.hidden('v2/orgs/acme/shared/scaffolds/t')).toBe(true);
});

it('rejects out-of-scope keys and move peers or invalid lengths before dispatch', async () => {
  const { mutations, proxy } = setup();
  for (const bad of [prefix, prefix + '../b', prefix + 'a//b', key.replace('acme', 'other')]) {
    await expect(proxy.hidden(bad)).rejects.toThrow();
    await expect(proxy.delete(key, 'v', bad)).rejects.toThrow();
    await expect(proxy.put(key, 'abc', 3, options, bad)).rejects.toThrow();
  }
  await expect(proxy.put(key, 'abc', -1)).rejects.toThrow('size');
  for (const fn of Object.values(mutations)) expect(fn).not.toHaveBeenCalled();
});

it.each([
  ['owner/sessions/', 's/'],
  ['orgs/acme/sessions/', 's/'],
  ['v2/orgs/acme/workspaces/', 'w/sessions/s/artifacts/'],
])('binds ledger writers and all keys to %s', async (base, suffix) => {
  const ledger = { apply: vi.fn().mockResolvedValue(true) };
  const writer = base + suffix;
  const change = { kind: 'observe', key: writer + 'item' } as const;
  await expect(orgStorageApply(ledger, base, writer, 1, [change])).resolves.toBe(true);
  expect(ledger.apply).toHaveBeenCalledWith(writer, 1, [change]);
  await expect(orgStorageApply(ledger, base, writer, 2, [change, { ...change, key }])).rejects.toThrow();
  await expect(orgStorageApply(ledger, base, writer + 'sub/', 2, [])).rejects.toThrow();
  await expect(orgStorageApply(ledger, base, 'x' + writer, 2, [])).rejects.toThrow();
  expect(ledger.apply).toHaveBeenCalledTimes(1);
});
