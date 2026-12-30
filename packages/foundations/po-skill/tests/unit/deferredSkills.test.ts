import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { WorkerThreads } from '@agimon-ai/po-contract';
import { createNodePlatform, createNodePlatformLayer } from '@agimon-ai/po-host-node';
import type { BuildSystemPromptOptions, Skill } from '@earendil-works/pi-coding-agent';
import { Effect, Exit } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SkillDiscoveryError } from '../../src/dataTypes/skillDiscoveryErrors';
import {
  buildPromptWithDeferredSkills,
  DeferredSkillLoader,
  expandDeferredSkillCommand,
} from '../../src/services/deferredSkills';

const workerThreads = Effect.runSync(Effect.provide(WorkerThreads, createNodePlatformLayer()));

function writeSkill(root: string, name = 'demo'): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { recursive: true });
  const filePath = path.join(directory, 'SKILL.md');
  fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nFollow the ${name} workflow.\n`);
  return filePath;
}

function skill(filePath: string, name = 'demo'): Skill {
  return {
    name,
    description: `Does ${name}.`,
    filePath,
    baseDir: path.dirname(filePath),
    sourceInfo: { source: 'local', scope: 'project', path: filePath },
    disableModelInvocation: false,
  } as Skill;
}

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('DeferredSkillLoader', () => {
  it('settles a cancelled worker without publishing skills', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const modulePath = path.join(root, 'skills-module.mjs');
    fs.writeFileSync(modulePath, 'export const loadSkills = () => ({ skills: [], diagnostics: [] });\n');
    const controller = new AbortController();
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      signal: controller.signal,
      piModuleUrl: pathToFileURL(modulePath).href,
      workerThreads,
    });
    const pending = loader.ready();
    controller.abort(new Error('cancelled discovery'));
    const snapshot = await pending;
    expect(snapshot.skills).toEqual([]);
    expect(snapshot.diagnostics.join(' ')).toContain('cancelled discovery');
  });

  it('schedules discovery instead of running it during construction or start', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const filePath = writeSkill(root);
    let scheduled: (() => void) | undefined;
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [filePath],
      invocation: { runExit: Effect.runPromiseExit },
      schedule: (load) => (scheduled = load),
    });

    const pending = loader.start();

    expect(scheduled).toBeTypeOf('function');
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    scheduled?.();
    await expect(pending).resolves.toMatchObject({ skills: [{ name: 'demo' }], diagnostics: [] });
  });

  it('shares exactly one promise across background start and first-input readiness', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    writeSkill(root);
    const scheduled: Array<() => void> = [];
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [root],
      invocation: { runExit: Effect.runPromiseExit },
      schedule: (load) => scheduled.push(load),
    });

    const background = loader.start();
    const firstInput = loader.ready();

    expect(firstInput).toBe(background);
    expect(scheduled).toHaveLength(1);
    scheduled[0]?.();
    await expect(firstInput).resolves.toMatchObject({ skills: [{ name: 'demo' }] });
  });

  it('turns discovery failure into diagnostics so first submission is not rejected', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [root],
      invocation: { runExit: Effect.runPromiseExit },
      schedule: (load) => load(),
      load: () => {
        throw new Error('unreadable');
      },
    });

    await expect(loader.ready()).resolves.toEqual({ skills: [], diagnostics: [`${root}: unreadable`] });
  });

  it('uses deferred scheduling by default and anchors pathless diagnostics to the working directory', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: { runExit: Effect.runPromiseExit },
      load: () => ({ skills: [], diagnostics: [{ message: 'discovery warning' }] }),
    });

    await expect(loader.ready()).resolves.toEqual({
      skills: [],
      diagnostics: [`${root}: discovery warning`],
    });
  });

  it('loads default skill discovery in a worker', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    writeSkill(root);
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [root],
      workerThreads,
    });

    await expect(loader.ready()).resolves.toMatchObject({ skills: [{ name: 'demo' }], diagnostics: [] });
  });

  it('finds the Pi skills module the worker imports in place of the slow main entry', async () => {
    const main = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
    const skills = (await import(path.join(path.dirname(main), 'core', 'skills.js'))) as { loadSkills?: unknown };

    expect(skills.loadSkills).toBeTypeOf('function');
  });

  it('imports the worker dependency from the resolved module URL instead of the session cwd', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const modulePath = path.join(root, 'skills-module.mjs');
    fs.writeFileSync(
      modulePath,
      "export function loadSkills() { return { skills: [], diagnostics: [{ message: 'resolved module' }] }; }\n",
    );
    const loader = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      piModuleUrl: pathToFileURL(modulePath).href,
      workerThreads,
    });

    await expect(loader.ready()).resolves.toEqual({
      skills: [],
      diagnostics: [`${root}: resolved module`],
    });
  });

  it('refuses non-local module URLs and missing workerThreads service', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const dataUrl = `data:text/javascript,${encodeURIComponent(
      'export function loadSkills() { return { skills: [], diagnostics: [] }; }',
    )}`;
    const refused = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      piModuleUrl: dataUrl,
      workerThreads,
    });
    const refusedSnapshot = await refused.ready();
    expect(refusedSnapshot.skills).toEqual([]);
    expect(refusedSnapshot.diagnostics.join(' ')).toContain('Expected a local file URL');

    const missingHost = new DeferredSkillLoader({ cwd: root, skillPaths: [] });
    const missingSnapshot = await missingHost.ready();
    expect(missingSnapshot.skills).toEqual([]);
    expect(missingSnapshot.diagnostics.join(' ')).toContain('WorkerThreads host service is required');
  });

  it('requires an admitted runtime invocation when loading in-process', () => {
    const loader = new DeferredSkillLoader({
      cwd: '/repo',
      skillPaths: [],
      load: () => ({ skills: [], diagnostics: [] }),
    });
    expect(() => loader.start()).toThrow('Deferred skill loader requires an admitted runtime invocation.');
  });

  it('returns diagnostics for pre-aborted signals, throwing schedules, and failed runtime exits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const load = vi.fn(() => ({ skills: [], diagnostics: [] }));
    const aborted = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: { runExit: Effect.runPromiseExit },
      signal: AbortSignal.abort(new Error('already stopped')),
      load,
    });
    await expect(aborted.ready()).resolves.toEqual({ skills: [], diagnostics: [root + ': already stopped'] });
    expect(load).not.toHaveBeenCalled();

    const abortedFailedExit = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: {
        runExit: async () => Exit.die(new SkillDiscoveryError({ message: 'runtime crashed', cause: undefined })),
      },
      signal: AbortSignal.abort(new Error('signal won')),
      load,
    });
    await expect(abortedFailedExit.ready()).resolves.toEqual({ skills: [], diagnostics: [root + ': signal won'] });

    const scheduleFailed = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: { runExit: Effect.runPromiseExit },
      schedule: () => {
        throw new Error('schedule denied');
      },
      load,
    });
    await expect(scheduleFailed.ready()).resolves.toEqual({ skills: [], diagnostics: [root + ': schedule denied'] });

    const failedExit = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: {
        runExit: async () => Exit.die(new SkillDiscoveryError({ message: 'invocation stopped', cause: undefined })),
      },
      load,
    });
    await expect(failedExit.ready()).resolves.toEqual({ skills: [], diagnostics: [root + ': invocation stopped'] });

    const controller = new AbortController();
    const abortedDuringRun = new DeferredSkillLoader({
      cwd: root,
      skillPaths: [],
      invocation: {
        runExit: async () => {
          controller.abort(new Error('aborted during run'));
          return Exit.die(new SkillDiscoveryError({ message: 'ignored', cause: undefined }));
        },
      },
      signal: controller.signal,
      load,
    });
    await expect(abortedDuringRun.ready()).resolves.toEqual({
      skills: [],
      diagnostics: [root + ': aborted during run'],
    });
  });
});

describe('deferred skill prompt integration', () => {
  it('expands a deferred skill before Pi sees the input', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deferred-skills-'));
    roots.push(root);
    const filePath = writeSkill(root);
    const hostFs = createNodePlatform().env(root);
    const skillBlock = `<skill name="demo" location="${filePath}">\nReferences are relative to ${path.dirname(filePath)}.\n\nFollow the demo workflow.\n</skill>`;

    expect(await expandDeferredSkillCommand('/skill:demo extra context', [skill(filePath)], hostFs)).toBe(
      `${skillBlock}\n\nextra context`,
    );
    expect(await expandDeferredSkillCommand('/skill:demo', [skill(filePath)], hostFs)).toBe(skillBlock);
  });

  it('leaves ordinary, unknown, and disappeared skill input unchanged', async () => {
    const hostFs = createNodePlatform().env(os.tmpdir());
    expect(await expandDeferredSkillCommand('hello', [], hostFs)).toBe('hello');
    expect(await expandDeferredSkillCommand('/skill:missing', [], hostFs)).toBe('/skill:missing');
    expect(await expandDeferredSkillCommand('/skill:gone', [skill('/missing/SKILL.md', 'gone')], hostFs)).toBe(
      '/skill:gone',
    );
  });

  it('appends the deferred inventory only when read is active', () => {
    const filePath = '/repo/demo/SKILL.md';
    const options = { cwd: '/repo', selectedTools: ['read'] } satisfies BuildSystemPromptOptions;

    expect(buildPromptWithDeferredSkills('base', options, [skill(filePath)])).toContain('<available_skills>');
    expect(buildPromptWithDeferredSkills('base', { ...options, selectedTools: ['bash'] }, [skill(filePath)])).toBe(
      'base',
    );
  });
});
