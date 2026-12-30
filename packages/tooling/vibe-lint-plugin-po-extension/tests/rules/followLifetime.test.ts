import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, it } from 'vitest';

import { followLifetime } from '../../src/rules/followLifetime.js';

it.each(['follow', 'followLeased', 'followDeferredDestructive'])(
  'requires ownership and withdrawal cleanup for %s',
  (method) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
    const file = path.join(root, 'src/services/demo/index.ts');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const check = (source: string) => {
      fs.writeFileSync(file, source);
      return followLifetime.check?.(file, root);
    };
    try {
      expect(check('scope.' + method + '(KEY, attach);')).toContain('stop handle');
      expect(check('const stop = scope.' + method + '(KEY, x => { x.register(value); });')).toContain('cleanup');
      expect(
        check('scope.own(scope.' + method + '(KEY, x => { const r = x.register(value); return () => r.dispose(); }));'),
      ).toBeNull();
      expect(check('let saved; const stop = scope.' + method + '(KEY, (svc) => { saved = svc; });')).toContain(
        'unleased followed service',
      );
      expect(
        check(
          'let saved; const stop = scope.' +
            method +
            '(KEY, (svc) => { saved = svc; return () => { saved = undefined; }; });',
        ),
      ).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
