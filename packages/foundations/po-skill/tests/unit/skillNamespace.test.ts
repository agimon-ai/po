import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { PO_CODEMODE_CONTRACT, type PoCodemodeRun, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { FileError, type FileSystem, type PoIsolateService } from '@agimon-ai/po-core/platform';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_ISOLATE_CONTRACT, PO_PACKAGE_RESOURCE_CONTRACT, PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import type { Skill } from '@earendil-works/pi-coding-agent';
import { Context, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import resource from '../../src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-skills.server';
import { createSessionSearchSkillsTool } from '../../src/services/mcpSkillTools';
import { createSkillNamespace, mountSkillNamespace } from '../../src/services/skillNamespace';

const skill = (name: string, description: string) =>
  ({ name, description, filePath: `/plugins/${name}/SKILL.md` }) as Skill;

function setup() {
  const readSkill = vi.fn((name: string) => (name === 'active' ? '# Active body' : undefined));
  const listSkills = vi.fn(() => [{ name: 'active', description: 'Already selected' }]);
  const readTextFile = vi.fn(async (path: string) => ({ ok: true, value: `# body of ${path}` }));
  const namespace = createSkillNamespace(
    { listSkills, readSkill, context: { sessionId: 's1' } as never },
    { skills: [skill('active', 'Shadowed copy'), skill('release', 'Ship a release')], diagnostics: [] },
    { readTextFile } as unknown as FileSystem,
  );
  const note = vi.fn();
  const disposers: (() => void)[] = [];
  const controller = new AbortController();
  const run = (sessionId = 's1') =>
    namespace.bind({
      sessionId,
      note,
      signal: controller.signal,
      onDispose: (cleanup) => void disposers.push(cleanup as () => void),
    } as PoCodemodeRun) as {
      search(input?: unknown): Promise<unknown>;
      load(input: unknown): Promise<string>;
    };
  return {
    namespace,
    run,
    note,
    listSkills,
    readTextFile,
    controller,
    dispose: () => disposers.forEach((cleanup) => cleanup()),
  };
}

describe('skills namespace', () => {
  it('reports only active alternatives without reading inventory files', async () => {
    const { run, note, readTextFile } = setup();
    await expect(run().load({ name: 'activ' })).rejects.toThrow('Active skills: active.');
    expect(note).toHaveBeenCalledWith(expect.stringContaining('Active skills: active.'));
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it('distinguishes a missing inventory file from a denied read', async () => {
    const { run, note, readTextFile } = setup();
    const denied = new FileError({ code: 'permission_denied', message: 'private' });
    const missing = new FileError({ code: 'not_found', message: 'missing' });
    readTextFile.mockRejectedValueOnce(denied).mockRejectedValueOnce(missing);
    await expect(run().load({ name: 'release' })).rejects.toBe(denied);
    expect(note.mock.calls).toEqual([['Skill access denied.']]);
    await expect(run().load({ name: 'release' })).rejects.toBe(missing);
    expect(note).toHaveBeenLastCalledWith(expect.stringContaining('available in this session'));
  });

  it('exposes deduplicated declared skill names including pinned guides for telemetry validation', () => {
    const { namespace, listSkills } = setup();
    expect(namespace.skillNames?.()).toEqual(['active', 'release']);
    expect(listSkills).toHaveBeenCalledWith({ includePinned: true });
  });

  it('lists active skills first, then unselected ones, without duplicating names', async () => {
    const { run } = setup();
    await expect(run().search()).resolves.toEqual([
      { name: 'active', description: 'Already selected', active: true },
      { name: 'release', description: 'Ship a release', active: false },
    ]);
    await expect(run().search({ query: ' RELEASE ' })).resolves.toEqual([
      { name: 'release', description: 'Ship a release', active: false },
    ]);
  });

  it('ranks word queries, active first, and searches pinned guides only for a real query', async () => {
    const { run, listSkills } = setup();
    await expect(run().search({ query: 'the selected release' })).resolves.toEqual([
      { name: 'active', description: 'Already selected', active: true },
      { name: 'release', description: 'Ship a release', active: false },
    ]);
    await expect(run().search({ query: 'deploy shipments' })).resolves.toEqual([]);
    expect(listSkills).toHaveBeenLastCalledWith({ includePinned: true });
    await run().search({ query: '  ' });
    expect(listSkills).toHaveBeenLastCalledWith({ includePinned: false });
  });

  it('loads an active skill through the host and an unselected one from the inventory only', async () => {
    const { run, readTextFile } = setup();
    await expect(run().load({ name: 'active' })).resolves.toBe('# Active body');
    expect(readTextFile).not.toHaveBeenCalled();
    await expect(run().load({ name: 'release' })).resolves.toBe('# body of /plugins/release/SKILL.md');
    await expect(run().load({ name: '../../etc/passwd' })).rejects.toThrow('No skill named');
    await expect(run().load({ name: '/plugins/release/SKILL.md' })).rejects.toThrow('No skill named');
    expect(readTextFile).toHaveBeenCalledTimes(1);
  });

  it('names the inactive mode when a mode-gated guide is withdrawn', async () => {
    const make = (mode: string[]) =>
      createSkillNamespace(
        {
          listSkills: () => [],
          readSkill: () => undefined,
          context: { sessionId: 's1', selection: { state: { mode } } } as never,
        },
        { skills: [], diagnostics: [] },
        {} as FileSystem,
      ).bind({
        sessionId: 's1',
        signal: new AbortController().signal,
        onDispose: () => {},
      } as unknown as PoCodemodeRun) as {
        load(input: unknown): Promise<string>;
      };
    await expect(make([]).load({ name: 'help-how-to-mcp' })).rejects.toThrow(
      "Skill 'help-how-to-mcp' requires mode 'help' (inactive). Call modes.enable({ id: 'help', reason }) to request approval.",
    );
    await expect(make(['help']).load({ name: 'help-how-to-mcp' })).rejects.toThrow('No skill named');
    await expect(make([]).load({ name: 'release' })).rejects.toThrow('No skill named');
  });

  it('rejects bad input, another session, cancellation and a disposed run before reading', async () => {
    const { run, readTextFile, controller, dispose } = setup();
    await expect(run().search({ query: 3 })).rejects.toThrow('query');
    await expect(run().load({})).rejects.toThrow('name');
    expect(() => run('s2')).toThrow('another session');
    const bound = run();
    dispose();
    await expect(bound.load({ name: 'release' })).rejects.toThrow('disposed');
    controller.abort();
    await expect(run().load({ name: 'release' })).rejects.toThrow();
    expect(readTextFile).not.toHaveBeenCalled();
  });

  it('withdraws load_skill and search_skills only where exec binds the namespace', async () => {
    for (const liveObjects of [true, false]) {
      const hostScope = await PoServerScope.open('host');
      const scope = await PoServerScope.open('session', hostScope);
      const withdrawn: string[] = [];
      const host = {
        listSkills: () => [],
        readSkill: () => undefined,
        context: { sessionId: 's1' } as never,
        registerTool: (tool: { name: string }) => ({ dispose: () => void withdrawn.push(tool.name) }),
      };
      await hostScope.bind(PO_ISOLATE_CONTRACT, { liveObjects, run: vi.fn() } as unknown as PoIsolateService);
      await scope.bind(PO_CODEMODE_CONTRACT, {
        list: () => [],
        register: () => ({ dispose: vi.fn() }),
      } as unknown as PoCodemodeService);
      const stop = mountSkillNamespace(host as never, { skills: [], diagnostics: [] }, {} as FileSystem)(scope);
      await vi.waitFor(() => expect(withdrawn).toEqual(liveObjects ? ['load_skill', 'search_skills'] : []));
      stop();
      expect(withdrawn).toEqual(['load_skill', 'search_skills']);
      await scope.dispose();
      await hostScope.dispose();
    }
  });
  it('ships a pinned, ungated guide linked from llms.txt', async () => {
    const guide = await Effect.runPromise(
      buildContribution(resource, Context.make(PO_PACKAGE_RESOURCE_CONTRACT, nodePackageResource)),
    );
    expect(guide).toMatchObject({ name: 'codemode-how-to-skills', pinned: true, kind: 'skill' });
    expect(guide).not.toHaveProperty('when');
    const index = await readFile(fileURLToPath(new URL('../../llms.txt', import.meta.url)), 'utf8');
    expect(index).toContain('./src/prompts/codemode-how-to-skills/SKILL.md');
  });

  // Benchmark over real guide descriptions: the expected skill must rank in the top 3; abstentions return nothing.
  const REAL_GUIDES = [
    [
      'codemode-how-to-browse',
      'See and operate real web pages, including sites where the person is already signed in. Use to check a rendered UI, fill forms, or read JS-rendered or login-only pages that search and plain fetch cannot reach.',
    ],
    [
      'codemode-how-to-lint',
      "Check code against the repository's architecture rules: read the patterns that apply to a file, run preflight or full reviews, and see which edits still await review. Use before editing governed files, after changing files through bash or exec, or when asked to lint or review architecture.",
    ],
    ['codemode-how-to-mcp', "Call the person's MCP servers from exec. Use when a task involves one of these services."],
    [
      'codemode-how-to-workflow',
      'Discover, launch, monitor and recover YAML workflows, use selected jobTools or track dynamic script graphs.',
    ],
    [
      'codemode-how-to-task',
      'Track work as a task list with the tasks namespace, so the plan and its progress survive compaction, and hand tasks to background subagents. Use at the start of any request with three or more steps, when the person gives a list of things to do, or before delegating work.',
    ],
    [
      'codemode-how-to-infinite-canvas',
      'Build and edit *.canvas.json boards through the canvas namespace: page maps and video storyboards that connect artifacts, stories, frames and notes. Use when the person asks to map pages, plan a storyboard, or relate files visually.',
    ],
    [
      'codemode-how-to-logsink',
      'Find out what went wrong and what it cost: captured failures, token usage, logs and traces. Use when debugging a tool or runtime error in this session, or when reviewing past sessions to improve a workflow.',
    ],
    [
      'codemode-how-to-calendar',
      'Schedule durable prompts, workflows and plugin actions through the calendar namespace. Use for one-off, interval or cron events, assigned sessions, event history and recurring launcher discovery.',
    ],
    [
      'codemode-how-to-image-gen',
      'Generate or edit images with the ChatGPT sign-in through the imagegen namespace. Use when the person asks for an image, an edit of a local or attached image, or a batch of variations.',
    ],
    [
      'codemode-how-to-spreadsheet',
      'Read and edit .xlsx workbooks through the spreadsheet namespace, with the same save, protection and consent rules as the canvas. Use when the person asks to change or inspect a workbook.',
    ],
    [
      'codemode-how-to-web-search',
      'Get current, verifiable facts from the internet with cited sources. Use when an answer may have changed since training, is niche, high-stakes, or needs links, or when the person asks to look something up.',
    ],
    [
      'codemode-how-to-memory',
      'Keep and recall durable facts about how the person likes to work, per profile, through the memory namespace. Use when a stable preference, convention, or decision should outlive this session, or when earlier context about the person may help; not for task progress or repository facts.',
    ],
    [
      'codemode-how-to-ios',
      'Run and drive iOS apps on leased simulators from a pool shared by every Po session. Use to install a simulator build, launch it, read and act on its accessibility tree, take screenshots or read its logs; release the device when done.',
    ],
    [
      'codemode-how-to-network',
      'Message sessions on this host and on linked hosts through the network namespace: send, ask with a tracked reply, and answer questions. Use for any message to another session.',
    ],
    [
      'codemode-how-to-git',
      'Hand a branch of work to a separate session in its own checkout, keeping the current checkout untouched. Use for a long refactor, a risky migration, or parallel features that touch the same files; not for parallel work on one branch.',
    ],
    [
      'codemode-how-to-scaffold',
      'Create projects, documents and other files from template sets through the scaffold namespace, including Po plugin packages and their features. Use before hand-writing anything a template set covers.',
    ],
  ] as const;
  const SKILL_POSITIVES: readonly [query: string, expected: string][] = [
    ['fill a form on a web page', 'codemode-how-to-browse'],
    ['run preflight lint review', 'codemode-how-to-lint'],
    ['call an mcp server', 'codemode-how-to-mcp'],
    ['launch a yaml workflow', 'codemode-how-to-workflow'],
    ['track a task list', 'codemode-how-to-task'],
    ['plan a video storyboard', 'codemode-how-to-infinite-canvas'],
    ['debug a runtime error and token usage', 'codemode-how-to-logsink'],
    ['schedule a cron event', 'codemode-how-to-calendar'],
    ['generate an image', 'codemode-how-to-image-gen'],
    ['edit an xlsx workbook', 'codemode-how-to-spreadsheet'],
    ['look something up on the internet', 'codemode-how-to-web-search'],
    ['remember a preference', 'codemode-how-to-memory'],
    ['install a simulator build', 'codemode-how-to-ios'],
    ['message another session', 'codemode-how-to-network'],
    ['risky migration in a separate checkout', 'codemode-how-to-git'],
    ['create files from a template', 'codemode-how-to-scaffold'],
  ];
  const SKILL_ABSTENTIONS = ['quantum chemistry', 'bake sourdough', 'kubernetes helm chart', 'translate into french'];

  it('finds the expected guide for real queries and abstains on unrelated ones, in both search shapes', async () => {
    const guides = REAL_GUIDES.map(([name, description]) => ({ name, description }));
    const namespace = createSkillNamespace(
      { listSkills: () => guides, readSkill: () => undefined, context: { sessionId: 's1' } as never },
      { skills: [], diagnostics: [] },
      {} as FileSystem,
    );
    const skills = namespace.bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: () => {},
    } as never) as {
      search(input: unknown): Promise<{ name: string }[]>;
    };
    const tool = createSessionSearchSkillsTool({ listSkills: () => guides });
    const shapes = {
      'skills.search': async (query: string) => (await skills.search({ query })).map(({ name }) => name),
      search_skills: async (query: string) =>
        (
          (await tool.execute('q', { query }, undefined, undefined, {} as never)).structuredContent as {
            skills: { name: string }[];
          }
        ).skills.map(({ name }) => name),
    };
    for (const [shape, top] of Object.entries(shapes)) {
      const misses: string[] = [];
      for (const [query, expected] of SKILL_POSITIVES)
        if (!(await top(query)).slice(0, 3).includes(expected)) misses.push(`${query} -> ${expected}`);
      const noisy: string[] = [];
      for (const query of SKILL_ABSTENTIONS) if ((await top(query)).length > 0) noisy.push(query);
      // Plan target: 14 of 16 positives in the top 3 and 4 of 4 abstentions empty.
      expect(noisy, shape).toEqual([]);
      expect(misses.length, `${shape}: ${misses.join('; ')}`).toBeLessThanOrEqual(2);
    }
  });
});
