import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { bashTargets } from '../../../src/services/bashTargets';

const nativePath = createNodePlatform().path;

const CWD = '/repo';
const targets = (command: string) => bashTargets(nativePath, command, CWD).sort();

describe('bashTargets', () => {
  it('reads redirection targets and ignores descriptor duplication', () => {
    expect(targets('echo hi > out.txt 2>&1')).toEqual(['/repo/out.txt']);
    expect(targets('printf x >>log/a.txt; cat a &> both.txt')).toEqual(['/repo/both.txt', '/repo/log/a.txt']);
    expect(targets('node run.js 2> err.txt >&2')).toEqual(['/repo/err.txt']);
    expect(targets('echo x > /dev/null')).toEqual([]);
  });

  it('reads the files writing commands name', () => {
    expect(targets('touch a.ts && rm -f b.ts | tee -a c.log')).toEqual(['/repo/a.ts', '/repo/b.ts', '/repo/c.log']);
    expect(targets('cp -r src/a.ts lib/a.ts; mv x y/z')).toEqual(['/repo/lib/a.ts', '/repo/y/z']);
    expect(targets("sed -i '' 's/a/b/' one.ts two.ts")).toEqual(['/repo/one.ts', '/repo/two.ts']);
    expect(targets('sed -i -e s/a/b/ one.ts')).toEqual(['/repo/one.ts']);
    expect(targets('git checkout main -- a.ts "b c.ts"')).toEqual(['/repo/a.ts', '/repo/b c.ts']);
    expect(targets('git restore --staged a.ts')).toEqual(['/repo/a.ts']);
    expect(targets('FOO=1 touch /abs/x.ts')).toEqual(['/abs/x.ts']);
  });

  it('names nothing it cannot know from the text', () => {
    expect(targets('pnpm build')).toEqual([]);
    expect(targets('git checkout main')).toEqual([]);
    expect(targets('echo x > "$OUT"; rm *.log; touch ~/x $(pwd)/y')).toEqual([]);
    expect(targets('cat <<EOF > notes.md\nhello\nEOF')).toEqual(['/repo/notes.md']);
  });
});
