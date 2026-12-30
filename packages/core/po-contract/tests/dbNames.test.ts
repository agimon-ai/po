import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { formatPluginDbObjectName as format, sanitizePluginDbPrefix as prefix } from '../src/exports/db';

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8);

describe('physical plugin identifiers', () => {
  it('reproduces the blocker baseline table name from its canonical package name', () => {
    expect(format(prefix('@agimon-ai/po-blocker'), 'items')).toBe('agimon_ai_po_blocker_f4f95ed7_items');
    expect(prefix('@agimon-ai/po_blocker')).not.toBe(prefix('@agimon-ai/po-blocker'));
  });
  it('preserves identity across punctuation, scope and truncated stems', () => {
    const packages = [
      'foo-bar',
      'foo_bar',
      '@a/foo-bar',
      '@b/foo-bar',
      '123',
      'sqlite',
      'po-host',
      'po_sessions',
      'po.db',
      'a'.repeat(19) + '-suffix',
      '@agimon-ai/po-registry',
      '@agimon-ai/po-registry-client',
    ];
    const names = packages.map(prefix);
    for (const [i, name] of names.entries()) {
      expect(name).toMatch(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*_[a-f0-9]{8}$/u);
      expect(name).not.toMatch(/^(?:sqlite|po_host|po_sessions|po_db)/u);
      expect(name.endsWith('_' + digest(packages[i]!))).toBe(true);
      expect(name.length).toBeLessThanOrEqual(29);
      for (const [j, other] of names.entries()) if (i !== j) expect((name + '_').startsWith(other + '_')).toBe(false);
    }
  });

  it('does not depend on database-specific implicit truncation', () => {
    const owner = prefix('z'.repeat(150));
    const exact = 'a'.repeat(33);
    expect(format(owner, exact)).toBe(owner + '_' + exact);
    for (const logical of [exact + 'a', exact + 'b']) {
      const name = format(owner, logical);
      expect(name).toBe(owner + '_' + 'a'.repeat(24) + '_' + digest(logical));
      expect(Buffer.byteLength(name)).toBe(63);
    }
  });

  it('rejects invalid physical identifiers', () => {
    for (const value of ['', 'schema.table', 'a__b', 'a b', 'escape"', 'ü']) {
      expect(() => format('valid', value)).toThrow();
      expect(() => format(value, 'valid')).toThrow();
    }
    expect(() => prefix('')).toThrow();
  });
});
