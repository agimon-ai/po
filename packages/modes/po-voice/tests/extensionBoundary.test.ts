import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nodeSpawnExtendedProcess } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionProcessSpawner } from '../src/services/infrastructure';
import { PiVoiceConfigService, type VoiceConfigRuntime } from '../src/services/voiceConfig';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const testVoiceConfigRuntime: VoiceConfigRuntime = {
  fs,
  path,
};

async function readSource(relativePath: string): Promise<string> {
  return readFile(path.join(packageDirectory, relativePath), 'utf8').catch(() => '');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('po voice extension boundaries', () => {
  it('does not load project configuration blindly from the process working directory', async () => {
    const implementation = await readSource('src/services/voiceConfig/index.ts');

    expect(implementation).not.toMatch(/configs\.load\(process\.cwd\(\)\)/u);
    expect(implementation).toMatch(/projectTrust|trusted|untrusted/u);
  });

  it('keeps production manual dictation behind the worker boundary', async () => {
    const implementation = await readSource('src/services/voiceDependencies/index.ts');
    const controller = await readSource('src/services/voiceWorkerSessionController/index.ts');

    expect(implementation).toMatch(
      /sessionController:\s*overrides.sessionController\s*\?\?\s*new VoiceWorkerSessionController\(/u,
    );
    expect(controller).toContain('VoiceWorkerClient');
    expect(controller).not.toMatch(/Ffmpeg|PcmFrame|encodePcm|transcribe\(/u);
  });

  it('keeps production autonomous capture and STT behind the worker boundary', async () => {
    const controller = await readSource('src/services/voiceWorkerAutoCaptureController/index.ts');
    expect(controller).toContain('VoiceWorkerClient');
    expect(controller).not.toMatch(/Ffmpeg|PcmFrame|encodePcm|\bBuffer\b|ArrayBuffer|\.transcribe\(/u);
  });

  it('keeps the standalone narration tool behind the controller playback boundary', async () => {
    const narrationTool = await readSource('src/services/voiceServer/index.ts');

    const execute = narrationTool.slice(
      narrationTool.indexOf("name: 'narrate'"),
      narrationTool.indexOf("name: 'transfer_voice'"),
    );
    expect(execute).toContain('mode.narrateAgent');
    expect(execute).not.toMatch(/modelRegistry|TtsAdapter|\.complete\(|\.speak\(/u);
  });

  it('passes only the admitted environment to voice subprocesses', async () => {
    vi.stubEnv('PO_VOICE_HOST_ONLY', 'host');
    const child = await new SessionProcessSpawner({ PO_VOICE_ADMITTED: 'session' }, nodeSpawnExtendedProcess).run(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify([process.env.PO_VOICE_ADMITTED, process.env.PO_VOICE_HOST_ONLY]))'],
    );
    expect(JSON.parse(child.stdout)).toEqual(['session', null]);
  });

  it('requires an admitted home before loading voice configuration', () => {
    expect(() => new PiVoiceConfigService({}, undefined, testVoiceConfigRuntime).load('/project')).toThrow(
      'admitted home directory',
    );
    expect(() => new PiVoiceConfigService({}).load('/project', '/home/user')).toThrow('host fs/path runtime');
  });

  it('ignores historical voice configuration without modifying it', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-fresh-'));
    const agentDirectory = path.join(home, 'agent');
    const legacy = path.join(agentDirectory, 'doom-voice', 'config.yaml');
    const stored = 'voice: [invalid';
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, stored);
    const env = { PI_CODING_AGENT_DIR: agentDirectory, PI_PROJECT_TRUST: 'untrusted' };
    try {
      expect(new PiVoiceConfigService(env, undefined, testVoiceConfigRuntime).load(home, home)).toEqual({
        projectTrust: 'ask',
      });
      expect(fs.readFileSync(legacy, 'utf8')).toBe(stored);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('prefers the shared Po config over the package config', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-shared-'));
    const agentDirectory = path.join(home, 'agent');
    const project = path.join(home, 'project');
    fs.mkdirSync(path.join(agentDirectory, 'po-voice'), { recursive: true });
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(agentDirectory, 'po-voice', 'config.yaml'), 'voice:\n  language: auto\n');
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'voice: [invalid');
    const env = { PI_CODING_AGENT_DIR: agentDirectory, PI_PROJECT_TRUST: 'untrusted' };

    expect(
      new PiVoiceConfigService(
        env,
        {
          host: () => ({ projectTrust: 'ask', voice: { language: 'en' } }),
          workspace: () => {
            throw new Error('untrusted');
          },
        },
        testVoiceConfigRuntime,
      ).load(project, home).voice?.language,
    ).toBe('en');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses the nearest checkout config from a subdirectory without inheriting a parent workspace', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-checkout-'));
    const parent = path.join(home, 'parent');
    const worktree = path.join(home, 'external-worktree');
    const nestedWorktree = path.join(parent, 'nested-worktree');
    fs.mkdirSync(path.join(parent, '.po'), { recursive: true });
    fs.mkdirSync(path.join(worktree, '.po'), { recursive: true });
    fs.mkdirSync(path.join(worktree, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(nestedWorktree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(parent, '.po', 'config.yaml'), 'voice:\n  language: en\n');
    fs.writeFileSync(path.join(worktree, '.po', 'config.yaml'), 'voice:\n  language: auto\n');
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /tmp/external-git');
    fs.writeFileSync(path.join(nestedWorktree, '.git'), 'gitdir: /tmp/nested-git');
    const env = { PI_PROJECT_TRUST: 'trusted' };
    try {
      const loader = new PiVoiceConfigService(
        env,
        {
          host: () => ({ projectTrust: 'ask' }),
          workspace: (root) => (root === worktree ? { projectTrust: 'ask', voice: { language: 'auto' } } : undefined),
        },
        testVoiceConfigRuntime,
      );
      expect(loader.load(path.join(worktree, 'src', 'nested'), home).voice?.language).toBe('auto');
      expect(loader.load(path.join(nestedWorktree, 'src'), home).voice).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('loads trusted project voice config through the Pi agent directory', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-trusted-'));
    const agentDirectory = path.join(home, 'agent');
    const project = path.join(home, 'project');
    fs.mkdirSync(path.join(agentDirectory, 'po-voice'), { recursive: true });
    fs.mkdirSync(path.join(project, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(agentDirectory, 'po-voice', 'config.yaml'),
      'projectTrust: ask\nvoice:\n  language: auto\n',
    );
    fs.writeFileSync(path.join(project, '.po', 'config.yaml'), 'projectTrust: always\nvoice:\n  language: en\n');
    const env = { PI_CODING_AGENT_DIR: agentDirectory, PI_PROJECT_TRUST: 'trusted' };

    expect(
      new PiVoiceConfigService(
        env,
        {
          host: () => ({ projectTrust: 'ask' }),
          workspace: () => ({ projectTrust: 'always', voice: { language: 'en' } }),
        },
        testVoiceConfigRuntime,
      ).load(project, home).voice?.language,
    ).toBe('en');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    { trust: 'untrusted', projectTrust: 'always' },
    { trust: 'trusted', projectTrust: 'never' },
  ])('ignores project config for $trust hosts with projectTrust $projectTrust', ({ trust, projectTrust }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-untrusted-'));
    const agentDirectory = path.join(home, 'agent');
    const project = path.join(home, 'project');
    fs.mkdirSync(path.join(agentDirectory, 'po-voice'), { recursive: true });
    fs.mkdirSync(path.join(project, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(agentDirectory, 'po-voice', 'config.yaml'),
      'projectTrust: ask\nvoice:\n  language: auto\n',
    );
    fs.writeFileSync(
      path.join(project, '.po', 'config.yaml'),
      `projectTrust: ${projectTrust}\nvoice:\n  language: en\n`,
    );
    const env = { PI_CODING_AGENT_DIR: agentDirectory, PI_PROJECT_TRUST: trust };

    const workspace = vi.fn(() => ({
      projectTrust: projectTrust === 'never' ? ('never' as const) : ('always' as const),
      voice: { language: 'en' },
    }));
    expect(
      new PiVoiceConfigService(env, { host: () => ({ projectTrust: 'ask' }), workspace }, testVoiceConfigRuntime).load(
        project,
        home,
      ).voice?.language,
    ).toBe('auto');
    expect(workspace).toHaveBeenCalledTimes(trust === 'trusted' ? 1 : 0);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('ignores malformed project config for an untrusted host', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-malformed-untrusted-'));
    const agentDirectory = path.join(home, 'agent');
    const project = path.join(home, 'project');
    fs.mkdirSync(path.join(agentDirectory, 'po-voice'), { recursive: true });
    fs.mkdirSync(path.join(project, '.po'), { recursive: true });
    fs.writeFileSync(
      path.join(agentDirectory, 'po-voice', 'config.yaml'),
      'projectTrust: ask\nvoice:\n  language: auto\n',
    );
    fs.writeFileSync(path.join(project, '.po', 'config.yaml'), 'voice: [invalid');
    const env = { PI_CODING_AGENT_DIR: agentDirectory, PI_PROJECT_TRUST: 'untrusted' };

    expect(new PiVoiceConfigService(env, undefined, testVoiceConfigRuntime).load(project, home).voice?.language).toBe(
      'auto',
    );
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses an empty safe config when files are absent and surfaces malformed global config', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-voice-missing-'));
    const agentDirectory = path.join(home, 'agent');
    const project = path.join(home, 'project');
    fs.mkdirSync(project);
    const env = { PI_CODING_AGENT_DIR: agentDirectory };
    expect(new PiVoiceConfigService(env, undefined, testVoiceConfigRuntime).load(project, home)).toEqual({
      projectTrust: 'ask',
    });

    fs.mkdirSync(path.join(agentDirectory, 'po-voice'), { recursive: true });
    fs.writeFileSync(path.join(agentDirectory, 'po-voice', 'config.yaml'), 'voice: [invalid');
    expect(() => new PiVoiceConfigService(env, undefined, testVoiceConfigRuntime).load(project, home)).toThrow(
      'Could not parse Po config',
    );
    fs.rmSync(home, { recursive: true, force: true });
  });
});
