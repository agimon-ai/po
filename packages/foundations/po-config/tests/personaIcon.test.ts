import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectPersonaIconAsync, readPersonaIconAsync } from '../src/exports/profiles';
import { testFs, ioContext } from './testFs';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-persona-icon-')));
  temporaries.push(root);
  const persona = path.join(root, 'persona');
  fs.mkdirSync(path.join(persona, 'folder'), { recursive: true });
  fs.writeFileSync(path.join(persona, 'avatar.png'), PNG);
  fs.writeFileSync(path.join(persona, 'fake.png'), 'not an image');
  fs.writeFileSync(path.join(root, 'outside.png'), PNG);
  fs.symlinkSync(path.join(root, 'outside.png'), path.join(persona, 'escape.png'));
  return { root, persona, env: createNodePlatform().env(root) };
}

describe('readPersonaIconAsync', () => {
  it.each([
    ['avatar.png', true],
    ['missing.png', false],
    ['fake.png', false],
    ['escape.png', false],
    ['../outside.png', false],
    ['folder', false],
  ])('agrees with the workspace-independent reader for %s', async (icon, readable) => {
    const { persona, env, root } = fixture();
    const reference = await readPersonaIconAsync(testFs, persona, icon, ioContext, path);
    expect(reference === undefined).toBe(!readable);
    expect(await readPersonaIconAsync(env, persona, icon, context, path)).toBe(reference);
    expect(await readPersonaIconAsync(env, persona, path.join(root, 'outside.png'), context, path)).toBeUndefined();
  });

  it('returns undefined when the persona directory does not exist', async () => {
    const { root, env } = fixture();
    expect(await readPersonaIconAsync(env, path.join(root, 'absent'), 'avatar.png', context, path)).toBeUndefined();
  });

  it('classifies ok, missing, invalid, and error in inspectPersonaIconAsync', async () => {
    const { root, persona, env } = fixture();
    expect(await inspectPersonaIconAsync(env, persona, 'avatar.png', context, path)).toMatchObject({
      status: 'ok',
      dataUrl: expect.stringMatching(/^data:image\/png;base64,/u),
    });
    expect(await inspectPersonaIconAsync(env, persona, 'missing.png', context, path)).toEqual({ status: 'missing' });
    for (const bad of ['fake.png', 'escape.png', '../outside.png', 'folder', path.join(root, 'outside.png')]) {
      expect(await inspectPersonaIconAsync(env, persona, bad, context, path), bad).toEqual({ status: 'invalid' });
    }
    expect(await inspectPersonaIconAsync(env, path.join(root, 'absent'), 'avatar.png', context, path)).toEqual({
      status: 'error',
    });
  });
});
