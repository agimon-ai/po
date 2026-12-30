import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { PoContract } from '@agimon-ai/po-contract';
import { contractFingerprint } from '@agimon-ai/po-transport';
import { Context } from 'effect';
import { describe, expect, it } from 'vitest';

import { builtinApiContract } from '../../src/schemas/builtinApiContracts';
import { canonicalContractJson } from '../../src/services/apiContracts';

const sourceDirectory = path.resolve(import.meta.dirname, '../../src');
const DECLARES = /defineServiceContract|Context\.Service<|definePoContract\(/u;

/** Every exported value of every source module that declares a service key or protocol contract. */
async function declaredExports(): Promise<unknown[]> {
  const entries = await readdir(sourceDirectory, { withFileTypes: true, recursive: true });
  const values: unknown[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.tsx?$/u.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
    const file = path.join(entry.parentPath, entry.name);
    if (!DECLARES.test(await readFile(file, 'utf8'))) continue;
    values.push(...Object.values((await import(file)) as Record<string, unknown>));
  }
  return values;
}

function isPoContract(value: unknown): value is PoContract {
  return (
    typeof (value as { name?: unknown } | null)?.name === 'string' &&
    typeof (value as { spec?: { methods?: unknown } }).spec?.methods === 'object'
  );
}

// Phase 0 baseline: a moved contract keeps its Effect key, scope, Chord fingerprint and built-in HTTP/socket
// document, or old clients break. The full built-in document lives in the session's baseline artifacts.
describe('po-core wire identities', () => {
  it(
    'keeps service-key identities, Chord fingerprints and the built-in API document',
    { timeout: 120_000 },
    async () => {
      const services = new Map<string, string>();
      const contracts = new Map<string, string>();
      for (const value of await declaredExports()) {
        if (Context.isKey(value)) {
          const key = value as unknown as { key: string; scope?: string; po?: { scope?: string } };
          services.set(key.key, key.po?.scope ?? key.scope ?? 'unscoped');
        } else if (isPoContract(value)) {
          contracts.set(`${value.name}@${String(value.spec.version)}`, contractFingerprint(value));
        }
      }
      const sorted = (map: Map<string, string>) => Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)));
      const builtinApi = createHash('sha256').update(canonicalContractJson(builtinApiContract)).digest('hex');
      const identities = { services: sorted(services), contracts: sorted(contracts), builtinApi };
      await expect(`${JSON.stringify(identities, null, 2)}\n`).toMatchFileSnapshot(
        '../fixtures/wire-baseline/identities.json',
      );
    },
  );
});
