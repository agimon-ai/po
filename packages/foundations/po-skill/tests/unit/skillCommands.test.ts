import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { createSkillCommands } from '../../src/extensions/workspaces/sessions/(backend)/_lib/skillCommands';

describe('skill commands', () => {
  it('admit the expanded skill without awaiting the turn, so the dispatching prompt acks at once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-skill-cmd-'));
    const filePath = path.join(dir, 'SKILL.md');
    fs.writeFileSync(filePath, '---\nname: demo\ndescription: d\n---\n\nBody.\n');
    const demo = { name: 'demo', description: 'd', filePath, baseDir: dir } as never;
    const hostFs = createNodePlatform().env(dir);
    const [, command] = createSkillCommands({ skills: [demo] } as never, '', [{ skills: [demo] }] as never, hostFs);
    const prompt = vi.fn(() => new Promise<void>(() => undefined));
    const admitPrompt = vi.fn(async () => undefined);

    await command!.execute('go', { session: { prompt, admitPrompt } } as never);

    expect(prompt).not.toHaveBeenCalled();
    expect(admitPrompt).toHaveBeenCalledWith(expect.stringContaining('Body.\n</skill>\n\ngo'), 'prompt', 'operator');
  });
});
