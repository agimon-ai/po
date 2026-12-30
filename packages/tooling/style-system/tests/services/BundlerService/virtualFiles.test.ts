/**
 * virtualFiles Tests
 *
 * TESTING PATTERNS:
 * - Real SQLite store in a temporary folder
 * - Table-driven CSS flattening cases
 */

import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeStyleSystemHost } from '../../../src/bin/nodeHost';
import {
  createVirtualFilesPlugin,
  flattenCss,
  VirtualFileStore,
} from '../../../src/services/BundlerService/virtualFiles';

const host = createNodeStyleSystemHost();

describe('VirtualFileStore', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'style-system-virtual-files-'));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('stores, replaces and evicts files per render and removes its folder on dispose', async () => {
    const scope = path.join(tempRoot, 'scope-a');
    const store = await VirtualFileStore.open(scope, host);

    expect(store.put('/app/a.tsx', 'r1', 'one')).toBe(true);
    expect(store.put('/app/a.tsx', 'r1', 'one')).toBe(false);
    store.put('/app/b.css', 'r1', 'css');
    // A later render takes over a row, so evicting the earlier render keeps it
    expect(store.put('/app/a.tsx', 'r2', 'two')).toBe(true);
    store.evict('r1');

    expect(store.get('/app/a.tsx')).toBe('two');
    expect(store.get('/app/b.css')).toBeUndefined();

    await store.dispose();
    expect(existsSync(scope)).toBe(false);
  });

  it('resolves only stored files under the root and loads any stored path', async () => {
    const root = path.join(tempRoot, 'root');
    const store = await VirtualFileStore.open(path.join(tempRoot, 'scope-b'), host);
    store.put(path.join(root, 'wrapper-1.css'), 'r1', '.a{}');
    store.put('/app/src/A.stories.tsx', 'r1', 'export {}');
    const plugin = createVirtualFilesPlugin(store, root, host) as unknown as {
      resolveId: (source: string) => string | undefined;
      load: (id: string) => string | undefined;
    };

    try {
      expect(plugin.resolveId('/wrapper-1.css?direct')).toBe(`${path.join(root, 'wrapper-1.css')}?direct`);
      expect(plugin.resolveId(path.join(root, 'wrapper-1.css'))).toBe(path.join(root, 'wrapper-1.css'));
      expect(plugin.resolveId('/missing.css')).toBeUndefined();
      expect(plugin.resolveId('react')).toBeUndefined();
      // Snapshotted real paths resolve normally and only load from the store
      expect(plugin.resolveId('/app/src/A.stories.tsx')).toBeUndefined();
      expect(plugin.load('/app/src/A.stories.tsx?v=1')).toBe('export {}');
      expect(plugin.load('/app/src/Other.tsx')).toBeUndefined();
      // Vite extracts inline HTML styles itself; the stored HTML must never be served as that CSS
      store.put(path.join(root, 'index-1.html'), 'r1', '<!DOCTYPE html><style>a{}</style>');
      expect(plugin.load(`${path.join(root, 'index-1.html')}?html-proxy&inline-css&index=0.css`)).toBeUndefined();
    } finally {
      await store.dispose();
    }
  });
});

describe('flattenCss', () => {
  const fromDir = '/ws/app/styles';
  const wrapperDir = '/ws/app/.tmp/style-system/root';

  it.each([
    ["@import './tokens.css';", "@import '/ws/app/styles/tokens.css';"],
    ['@import "../theme.css" layer(theme);', '@import "/ws/app/theme.css" layer(theme);'],
    ["@source '../src';", "@source '/ws/app/src';"],
    ["@source not './legacy';", "@source not '/ws/app/styles/legacy';"],
    ["@plugin './plugin.js';", "@plugin '/ws/app/styles/plugin.js';"],
    ["@config '../tailwind.config.js';", "@config '/ws/app/tailwind.config.js';"],
    ["@reference './base.css';", "@reference '/ws/app/styles/base.css';"],
    ["@import 'tailwindcss' source('../src');", "@import 'tailwindcss' source('/ws/app/src');"],
    ['.a { background: url(./bg.png); }', '.a { background: url(../../../styles/bg.png); }'],
    [".a { background: url('../img/bg.png'); }", ".a { background: url('../../../img/bg.png'); }"],
    ["@import 'tailwindcss';", "@import 'tailwindcss';"],
    ["@import '@agimon-ai/po-web-components/styles.css';", "@import '@agimon-ai/po-web-components/styles.css';"],
    ["@import '/abs/x.css';", "@import '/abs/x.css';"],
    ['.a { background: url(data:image/png;base64,AA); }', '.a { background: url(data:image/png;base64,AA); }'],
    ["/* @import './commented.css'; */", "/* @import './commented.css'; */"],
  ])('%s', (input, expected) => {
    expect(flattenCss(input, fromDir, wrapperDir, host)).toBe(expected);
  });
});
