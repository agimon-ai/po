import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

describe('@agimon-ai/po-contract CJS smoke', () => {
  it('loads every subpath via require() without ESM-only crashes', () => {
    const subpaths = ['index', 'context', 'json', 'delta', 'sqlite', 'env', 'destination'];
    for (const name of subpaths) {
      const mod = require(resolve(packageRoot, `dist/${name}.cjs`)) as Record<string, unknown>;
      expect(Object.keys(mod).length).toBeGreaterThan(0);
    }
  });

  it('preserves withAbortSignal and PoProtocolError across CJS and ESM copies', () => {
    const script = `
      const { pathToFileURL } = require('node:url');
      const { resolve } = require('node:path');
      const cjsRoot = require(resolve('dist/index.cjs'));
      const cjsCtx = require(resolve('dist/context.cjs'));
      Promise.all([
        import(pathToFileURL(resolve('dist/index.js')).href),
        import(pathToFileURL(resolve('dist/context.js')).href),
      ]).then(([esmRoot, esmCtx]) => {
        const cjsErr = new cjsRoot.PoProtocolError({ code: 'forbidden', message: 'nope' });
        const errCross = esmRoot.isPoProtocolError(cjsErr, 'forbidden') && (cjsErr instanceof esmRoot.PoProtocolError);
        const c1 = new AbortController();
        const c2 = new AbortController();
        const ctx1 = cjsCtx.withAbortSignal(c1.signal, cjsCtx.BACKGROUND_CONTEXT);
        const ctx2 = esmCtx.withAbortSignal(c2.signal, ctx1);
        const before = ctx2.abortSignal?.aborted === false;
        c1.abort();
        const after = ctx2.abortSignal?.aborted === true;
        console.log(JSON.stringify({ errCross, before, after }));
      });
    `;
    const res = spawnSync(process.execPath, ['-e', script], { cwd: packageRoot, encoding: 'utf8' });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({ errCross: true, before: true, after: true });
  });
});
