import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const CACHE_PACKAGE_ROOT = path.resolve(PACKAGE_ROOT, '../../foundations/po-cache');

function source(relativePath: string): string {
  return fs.readFileSync(path.join(PACKAGE_ROOT, relativePath), 'utf8');
}

describe('startup module graph boundaries', () => {
  it('loads domain switching through the standalone fixed-core package', () => {
    const composition = source('src/builders/cli/extensionAssembler/index.ts');

    expect(composition).toContain('@agimon-ai/po-domain/extensions/server');
    expect(composition).not.toContain('OWN_ENTRIES.domains');
  });

  it('does not use the config root barrel from startup-selected entries', () => {
    const paths = ['src/extensions/server.ts', 'src/composition/harnessState/index.ts'];

    for (const relativePath of paths) {
      expect(source(relativePath), relativePath).not.toMatch(/from ['"]@agimon-ai\/po-config['"]/u);
    }
  });

  it('keeps the MCP skill optimizer-free while native server owns cache accounting, without a Pi entry', () => {
    expect(fs.existsSync(path.join(CACHE_PACKAGE_ROOT, 'dist/extensions/pi.mjs'))).toBe(false);
    const cacheMcp = fs.readFileSync(path.join(CACHE_PACKAGE_ROOT, 'dist/extensions/mcp.mjs'), 'utf8');
    expect(cacheMcp).toContain('po-use-cache');
    expect(cacheMcp).not.toMatch(/pi-cache-optimizer|nativeOptimizer|optimizerSupport|session_start/u);
    const cacheServer = fs.readFileSync(path.join(CACHE_PACKAGE_ROOT, 'dist/extensions/server.mjs'), 'utf8');
    expect(cacheServer).toContain('yield* createNativeOptimizer(invocation, agent.context, ');
    expect(cacheServer).toContain('src/services/optimizerSupport/index.ts');
    expect(cacheServer).not.toMatch(/from ["']pi-cache-optimizer/u);
  });
});
