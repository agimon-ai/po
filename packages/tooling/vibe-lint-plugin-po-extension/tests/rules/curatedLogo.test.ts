import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { poCuratedLogo } from '../../src/rules/curatedLogo.js';

it('checks shipped logo ownership, format, size and containment for curated members', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-logo-'));
  try {
    const write = (relative: string, content: string | Buffer) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    };
    write(
      'scripts/po-plugin-catalog.json',
      JSON.stringify({ layers: [{ packages: [{ name: 'one' }, { name: 'two' }] }] }),
    );
    const manifest = (name: string, logo?: string, files = ['store']) =>
      write('layers/test/' + name + '/package.json', JSON.stringify({ name, poPlugin: { logo }, files }));
    const file = manifest('one');
    manifest('two');
    const check = () => poCuratedLogo.check?.(file, root);
    expect(check()).toContain('exactly one');
    const logo = 'store/icon.svg';
    manifest('one', logo);
    write('layers/test/one/' + logo, '<svg/>');
    expect(check()).toBeNull();
    manifest('two', logo);
    expect(check()).toContain('exactly one');
    manifest('two');
    manifest('one', logo, []);
    expect(check()).toContain('files');
    manifest('one', logo);
    write('layers/test/one/' + logo, Buffer.alloc(32769));
    expect(check()).toContain('over 32 KB');
    write('layers/test/one/' + logo, 'not an image');
    expect(check()).toContain('Invalid');
    manifest('one', '../icon.svg');
    expect(check()).toContain('outside');
    const link = write('layers/test/one/' + logo, '');
    fs.unlinkSync(link);
    fs.symlinkSync(write('outside.svg', '<svg/>'), link);
    manifest('one', logo);
    expect(check()).toContain('outside');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
