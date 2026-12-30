import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, it, expect } from 'vitest';

describe('run control locale parity', () => {
  const root = 'src/extensions/workspaces/sessions/(frontend)';
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((path) => /\.tsx?$/.test(path));
  const keys = new Set(
    files.flatMap((path) => readFileSync(join(root, path), 'utf8').match(/task\.ui\.control\.\w+/g) ?? []),
  );
  it.each(['vi', 'zh-CN'])('translates every control key in %s', (locale) => {
    const messages = JSON.parse(readFileSync('locales/' + locale + '.json', 'utf8')) as Record<string, string>;
    expect(keys.size).toBeGreaterThan(0);
    for (const key of keys) expect(messages[key], key).toBeTruthy();
  });
});
