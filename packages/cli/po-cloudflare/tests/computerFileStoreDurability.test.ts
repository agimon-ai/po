/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

import { expect, it } from 'vitest';

import { ComputerFileStore } from '../src/composition/computerFileStore';

it('requires durability evidence to be reviewed when the installed Computer provider changes', () => {
  const root = new URL('../node_modules/@cloudflare/computer/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  expect(manifest.version).toBe('0.11.5');
  const source = readFileSync(new URL('dist/index.js', root), 'utf8');
  expect(source).toContain('new SQLiteWorkspaceProvider(this.#db');
  const mount = source.match(/function R2Bucket\([\s\S]*?\n}/)?.[0];
  expect(mount).toContain('strategy: "eager"');
  expect(mount).toContain('await bucket.get(');
  expect(mount).not.toContain('bucket.put(');
  const changes = source.match(/CREATE TABLE IF NOT EXISTS vfs_changes \([\s\S]*?\n  \)/)?.[0];
  expect(changes).toContain("CHECK(op IN ('delete'))");
  expect(changes).not.toContain('dirty');
});

it('blocks Phase 6 before eviction without relying on a shutdown callback', () => {
  expect(() => ComputerFileStore.requireDurability()).toThrow(/no verified workspace-sync journal/);
});
