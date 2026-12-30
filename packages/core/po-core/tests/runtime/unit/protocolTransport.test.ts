import fs from 'node:fs';
import path from 'node:path';

import { createPoProtocolServer as createProtocolServer } from '@agimon-ai/po-transport';
import { Type } from 'typebox';
import { expect, it } from 'vitest';

import { createProtocolClient, memoryLinkPair } from '../../../src/exports/protocolTransport';
import { createLiveValue, definePoContract } from '../../../src/exports/sessionProtocol';

const ENTRY = path.resolve(__dirname, '../../../src/exports/protocolTransport.ts');

/** Every source file the entry loads at runtime, following relative value imports (type-only ones vanish). */
function runtimeGraph(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    const text = fs.readFileSync(file, 'utf8');
    seen.set(file, text);
    for (const [, kind, specifier] of text.matchAll(/^(?:import|export)\s+(type\s+)?[^'"]*?from\s+'([^']+)'/gmu)) {
      if (kind || !specifier.startsWith('.')) continue;
      const base = path.resolve(path.dirname(file), specifier);
      const resolved = [`${base}.ts`, path.join(base, 'index.ts')].find((candidate) => fs.existsSync(candidate));
      if (resolved) visit(resolved);
    }
  };
  visit(entry);
  return seen;
}

it('loads no Effect or server code, so web and native bundles stay client-only', () => {
  const graph = runtimeGraph(ENTRY);
  expect(graph.size).toBeGreaterThanOrEqual(1);
  for (const [file, text] of graph) {
    expect(file, file).not.toMatch(/[/\\]src[/\\]server[/\\]/u);
    expect(text, file).not.toMatch(/from\s+'(?:cordis|@cordisjs\/[^']*)'/u);
  }
});

it('connects a client over a link and reads live state', async () => {
  const Counter = definePoContract('po.test.transport', {
    version: 1,
    params: {},
    state: { count: Type.Number() },
    methods: {},
  });
  const server = createProtocolServer<{ user: string }>({ name: 'transport' });
  server.serve(Counter, () => ({ count: createLiveValue(7) }));
  const client = createProtocolClient({
    openLink: async () => {
      const [serverEnd, clientEnd] = memoryLinkPair();
      server.accept(serverEnd, { user: 'ada' });
      return clientEnd;
    },
  });
  try {
    await client.connect();
    const ref = await client.get(Counter, {});
    await expect.poll(() => ref.count.value).toBe(7);
  } finally {
    client.dispose();
    await server.close();
  }
});
