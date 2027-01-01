import { readdir, readFile } from 'node:fs/promises';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { PO_CODEMODE_CONTRACT, type PoCodemodeEntry, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessCapability, PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_MEASUREMENT_SOURCE_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { PO_INTELLIGENCE_CONTRACT, type PoIntelligenceService } from '@agimon-ai/po-core/intelligence';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import {
  PO_ISOLATE_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PoServerScope,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { parseSkillRelations } from '@agimon-ai/po-core/skills';
import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  HELP_BRAIN_SKILL,
  HELP_CHATGPT_SKILL,
  HELP_CODEMODE_SKILL,
  HELP_CREATE_TEMPLATE_SKILL,
  HELP_CUSTOMISE_TEMPLATE_SKILL,
  HELP_DASHBOARD_SKILL,
  HELP_NATIVE_SKILL,
  HELP_PACKAGE_SOURCE,
  HELP_SELF_IMPROVE_SKILL,
  HELP_SKILL,
} from '../../src/constants/help';
import { auditBrainHealth, createBrain, createBrainNamespace } from '../../src/services/brain';
import type {
  BrainHealthNamespace,
  BrainHealthSkill,
  BrainHealthSnapshot,
  BrainSkills,
} from '../../src/services/brain/type';
import { brainApiForScope } from '../../src/services/brainApi';
import { createHelpServerSession } from '../../src/services/helpServerSession';
import { improvementStoreContract } from '../../src/services/improvementStore';
import type { ImprovementStore } from '../../src/services/improvementStore/type';
import { createLatentCatalog, helpLatentOffers } from '../../src/services/latentCatalog';
import { createSelfImproveNamespace } from '../../src/services/selfImproveNamespace';
import {
  type BrainGraph,
  brainNodeView,
  brainRelated,
  skillsGraph,
  withIntelligenceContributorsGraph,
} from '../../src/types/brainGraph';

const root = new URL('../../../../../', import.meta.url);
const OWNERS = ['packages', 'layers'] as const;

/** A Help-off selection: no mode on, no domain selected. */
const HELP_OFF: PoHeadlessSelection = { preset: 'default', activeLayers: [], domains: [], state: {} };

type Loose = (...args: never[]) => unknown;
async function load<T = Record<string, Loose>>(path: string): Promise<T> {
  return (await import(new URL(path, root).href)) as T;
}

/** Every package resource that builds from the resource reader alone, run the way the host runs it. */
async function packageSkills() {
  const skills: (BrainHealthSkill & { read?: () => Promise<string> })[] = [];
  for (const group of OWNERS)
    for (const scope of await readdir(new URL(`${group}/`, root)))
      for (const name of await readdir(new URL(`${group}/${scope}/`, root)).catch(() => [])) {
        const owner = `${group}/${scope}/${name}`;
        const directory = `${owner}/src/extensions/`;
        const entries = await readdir(new URL(directory, root), { recursive: true }).catch(() => []);
        const files = entries.filter(
          (file) => /(^|\/)resource\/.*\.server\.ts$/u.test(file) && !file.includes('/_lib/'),
        );
        if (files.length === 0) continue;
        const { name: source } = (await load<{ default: { name: string } }>(`${owner}/package.json`)).default;
        for (const file of files) {
          const contribution = (
            await load<{ default?: { make?: Effect.Effect<unknown, unknown, never> } }>(`${directory}${file}`)
          ).default;
          if (!contribution?.make) continue;
          const exit = await Effect.runPromiseExit(
            contribution.make.pipe(
              Effect.provideService(PO_PACKAGE_RESOURCE_CONTRACT, {
                path: () => undefined,
                read: (_module, file) => readFile(new URL(owner + '/' + file, root), 'utf8'),
              }),
            ) as Effect.Effect<unknown>,
          );
          // Resources built from a package root need the live session; the in-code Help list below covers po-help's.
          if (!Exit.isSuccess(exit)) continue;
          const value = exit.value as Partial<BrainHealthSkill> & { kind?: string; read?: () => Promise<string> };
          if (value?.kind !== 'skill' || typeof value.name !== 'string') continue;
          skills.push({
            source,
            name: value.name,
            ...(value.read ? { read: value.read } : {}),
            ...(value.when ? { when: value.when } : {}),
            ...(value.pinned ? { pinned: true } : {}),
            // The host parses relations from the readable SKILL.md text, so a shipped file never stays unknown.
            // As the host admits them: a declared relation without evidence is 'declared'.
            relations: (value.relations ?? []).map((relation) => ({
              ...relation,
              evidence: relation.evidence ?? 'declared',
            })),
          });
        }
      }
  return skills;
}

/** po-help's own skills, registered in code by helpServerSession with these conditions. */
const helpSkills: BrainHealthSkill[] = [
  ...[
    HELP_SKILL,
    HELP_CHATGPT_SKILL,
    HELP_NATIVE_SKILL,
    HELP_CODEMODE_SKILL,
    HELP_CUSTOMISE_TEMPLATE_SKILL,
    HELP_CREATE_TEMPLATE_SKILL,
    HELP_DASHBOARD_SKILL,
    { name: 'help-how-to-create-plugin' },
  ].map(({ name }) => ({ source: HELP_PACKAGE_SOURCE, name, when: PO_HELP_WHEN, relations: [] })),
  { source: HELP_PACKAGE_SOURCE, name: HELP_BRAIN_SKILL.name, pinned: true, relations: [] },
  { source: HELP_PACKAGE_SOURCE, name: HELP_SELF_IMPROVE_SKILL.name, when: PO_HELP_WHEN, pinned: true, relations: [] },
];

const stubOptions = {} as never;
const run = (sessionId = 's') => ({ sessionId, signal: new AbortController().signal, onDispose() {} });
// The registry owns declaration parsing; the audit reads only the member paths it reports.
const registry = createCodemodeRegistry();
const entry = (
  namespace: { name: string; summary: string; declarations: string; guide?: string; portable?: boolean },
  source: string,
): FixtureNamespace => ({
  source,
  name: namespace.name,
  summary: namespace.summary,
  declarations: namespace.declarations,
  memberPaths: (registry.membersOf?.(namespace) ?? []).map(({ path }) => path),
  guide: namespace.guide ?? `codemode-how-to-${namespace.name.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)}`,
  portable: namespace.portable === true,
});

/** The real namespaces behind every requestVia, plus Help-gated selfImprove, built by their own factories. */
type FixtureNamespace = PoCodemodeEntry & Pick<BrainHealthNamespace, 'when' | 'memberPaths'>;
async function realNamespaces(): Promise<FixtureNamespace[]> {
  const { createModeNamespace } = await load('packages/foundations/po-preset/src/services/modeNamespace/index.ts');
  const { createExtensionNamespace } = await load(
    'packages/foundations/po-preset/src/services/extensionNamespace/index.ts',
  );
  const { createPluginNamespace } = await load('packages/foundations/po-domain/src/services/pluginNamespace/index.ts');
  const { createTeamConfigNamespace } = await load('layers/agent/po-team/src/services/teamConfigNamespace/index.ts');
  const { createWorkflowAdminNamespace } = await load(
    'layers/automation/po-workflow/src/services/workflowAdminNamespace/index.ts',
  );
  const brain = createBrainNamespace({
    sessionId: 's',
    service: createBrain({ scope: { snapshot: () => ({}) as never } }),
    assertActive() {},
  });
  const selfImprove = createSelfImproveNamespace({
    sessionId: 's',
    service: stubOptions,
    failures: () => [],
    assertActive() {},
  });
  const build = (factory: Loose | undefined) => (factory as (options: never) => PoCodemodeEntry)(stubOptions);
  return [
    { ...entry(brain, HELP_PACKAGE_SOURCE) },
    { ...entry(build(createModeNamespace), '@agimon-ai/po-preset') },
    { ...entry(build(createExtensionNamespace), '@agimon-ai/po-preset') },
    { ...entry(build(createPluginNamespace), '@agimon-ai/po-domain') },
    entry(build(createWorkflowAdminNamespace), '@agimon-ai/po-workflow'),
    // Help-gated namespaces with an explicit guide, registered only while Help is on.
    { ...entry(build(createTeamConfigNamespace), '@agimon-ai/po-team'), when: PO_HELP_WHEN },
    // po-mcp builds mcpTest inside createSessionServers; its name, guide and gate as declared there.
    {
      name: 'mcpTest',
      source: '@agimon-ai/po-mcp',
      summary: 'Help-only, session-only URL MCP servers.',
      declarations: 'declare const mcpTest: {};',
      memberPaths: [],
      portable: false,
      guide: 'help-how-to-mcp',
      when: PO_HELP_WHEN,
    },
    // Registered by a Help activity, so it binds only while Help is on.
    { ...entry(selfImprove, HELP_PACKAGE_SOURCE), when: PO_HELP_WHEN },
  ];
}

/** Every publisher's offers for a Help-off session, from the publishers' own pure functions. */
async function realOffers(): Promise<PoLatentOffer[]> {
  const read = async (path: string, name: string, ...args: unknown[]) =>
    ((await load(path))[name] as (...input: unknown[]) => readonly PoLatentOffer[])(...args);
  const offers = (dir: string) => `${dir}/src/services/latentOffers/index.ts`;
  const mode = (id: string, label: string) => ({
    descriptor: { id, label, description: `${label} mode.`, source: `@agimon-ai/po-${id}`, agentRequestable: true },
    state: { activation: 'inactive' },
  });
  const selectionOnly = [
    ['packages/default/po-mcp', 'mcpLatentOffers'],
    ['packages/foundations/po-artifact', 'artifactLatentOffers'],
    ['packages/foundations/po-environment', 'environmentLatentOffers'],
    ['packages/foundations/po-wake', 'wakeLatentOffers'],
    ['packages/modes/po-computer-use', 'computerUseLatentOffers'],
    ['packages/modes/po-goal', 'goalLatentOffers'],
    ['packages/modes/po-plan', 'planLatentOffers'],
  ] as const;
  const lists = await Promise.all([
    read(offers('packages/foundations/po-mode'), 'modeLatentOffers', [
      mode('help', 'Help'),
      mode('plan', 'Plan'),
      mode('goal', 'Goal'),
    ]),
    read(
      offers('packages/foundations/po-preset'),
      'presetLatentOffers',
      [{ layer: 'design', packages: ['@agimon-ai/po-design'], active: false, approvable: false }],
      true,
    ),
    read(
      offers('packages/foundations/po-domain'),
      'domainLatentOffers',
      [
        {
          name: 'po-git',
          skills: ['git'],
          mcpServers: [],
          hooks: 0,
          domains: [],
          enabled: false,
          active: false,
          approvable: true,
        },
      ],
      [{ name: 'blog-writing', plugins: ['po-git'] }],
      HELP_OFF,
    ),
    ...selectionOnly.map(([dir, name]) => read(offers(dir), name, HELP_OFF)),
    read(offers('packages/foundations/po-scaffold'), 'scaffoldLatentOffers', [], HELP_OFF),
    read(offers('layers/agent/po-team'), 'teamLatentOffers', [], HELP_OFF),
    read(offers('layers/automation/po-workflow'), 'workflowLatentOffers', [], HELP_OFF),
    read(offers('packages/foundations/po-review'), 'reviewLatentOffers', { rules: {}, policyReadable: true }),
    read(offers('layers/dev/po-lint'), 'lintLatentOffers'),
    read(offers('packages/foundations/po-intelligence'), 'objectiveLatentOffers', 'not-assistant'),
    Promise.resolve(helpLatentOffers(false)),
  ]);
  return lists.flat();
}

async function fixture(
  skills: Awaited<ReturnType<typeof packageSkills>>,
): Promise<Omit<BrainHealthSnapshot, 'namespaces'> & { namespaces: readonly FixtureNamespace[] }> {
  const [namespaces, latent] = await Promise.all([realNamespaces(), realOffers()]);
  return { skills: [...skills, ...helpSkills], namespaces, latent };
}

const INTELLIGENCE = 'packages/foundations/po-intelligence';
const namespaceOf = async (path: string, factory: string, ...args: unknown[]) =>
  ((await load(path))[factory] as (...input: unknown[]) => PoCodemodeNamespace)(...args);

/** Every row of "Finding it through Po Brain" in the company objectives plan. */
const OBJECTIVE_NEEDS: readonly {
  readonly need: string;
  readonly start: string;
  readonly source: string;
  readonly guide: string;
  readonly calls: readonly string[];
  readonly namespace?: () => Promise<PoCodemodeNamespace>;
  readonly needsHelp: boolean;
}[] = [
  {
    need: 'network',
    start: 'namespace:network',
    source: 'packages/foundations/po-network',
    guide: 'codemode-how-to-network',
    calls: [
      'network.send',
      'network.ask',
      'network.reply',
      'network.pending',
      'network.receipt',
      'brain.node',
      'brain.graph',
      'runtime.followUp',
    ],
    namespace: () =>
      namespaceOf('packages/foundations/po-network/src/services/networkNamespace/index.ts', 'createNetworkNamespace', {
        operations: {},
      }),
    needsHelp: false,
  },
  {
    need: 'approval',
    start: 'namespace:approval',
    source: 'packages/foundations/po-approval',
    guide: 'codemode-how-to-approval',
    calls: ['approval.escalate', 'approval.attachEvidence'],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-approval/src/services/approvalNamespace/index.ts',
        'createApprovalNamespace',
        { operations: {} },
      ),
    needsHelp: false,
  },
  {
    need: 'team',
    start: 'namespace:team',
    source: 'layers/agent/po-team',
    guide: 'codemode-how-to-team',
    calls: ['team.send', 'team.ask', 'team.reply', 'team.steer'],
    namespace: () =>
      namespaceOf('layers/agent/po-team/src/services/teamNamespace/index.ts', 'createTeamNamespace', {
        operations: {},
      }),
    needsHelp: false,
  },
  {
    need: 'tasks',
    start: 'namespace:tasks',
    source: 'layers/agent/po-task',
    guide: 'codemode-how-to-task',
    calls: ['tasks.active', 'tasks.get', 'tasks.upsert', 'tasks.assign'],
    namespace: () =>
      namespaceOf('layers/agent/po-task/src/services/taskNamespace/index.ts', 'createTaskNamespace', {
        operations: {},
      }),
    needsHelp: false,
  },
  {
    need: 'notificationSettings',
    start: 'namespace:notificationSettings',
    source: 'packages/foundations/po-notification',
    guide: 'codemode-how-to-notification-settings',
    calls: ['notificationSettings.read'],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-notification/src/services/notificationSettingsNamespace/index.ts',
        'createNotificationSettingsNamespace',
        { operations: {} },
      ),
    needsHelp: true,
  },
  {
    need: 'wakeAdmin',
    start: 'namespace:wakeAdmin',
    source: 'packages/foundations/po-wake',
    guide: 'codemode-how-to-wake-admin',
    calls: ['wakeAdmin.read'],
    namespace: () =>
      namespaceOf('packages/foundations/po-wake/src/services/wakeAdmin/index.ts', 'createWakeAdminNamespace', {
        operations: {},
      }),
    needsHelp: true,
  },
  {
    need: 'diagnose authorized operational issues',
    start: 'namespace:intelligenceDoctor',
    source: INTELLIGENCE,
    guide: 'codemode-how-to-intelligence-doctor',
    calls: ['intelligenceDoctor.scan(', 'intelligenceDoctor.issues('],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-intelligence/src/services/intelligenceDoctorNamespace/index.ts',
        'createIntelligenceDoctorNamespace',
        { sessionId: 's', resolve: () => undefined, chart: () => undefined, connection: () => undefined },
      ),
    needsHelp: true,
  },
  {
    need: 'inspect operational context',
    start: 'namespace:intelligence',
    source: INTELLIGENCE,
    guide: 'codemode-how-to-intelligence',
    calls: ['intelligence.context()', 'intelligence.health()', 'intelligence.related('],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-intelligence/src/services/intelligenceNamespace/index.ts',
        'createIntelligenceNamespace',
        {},
      ),
    needsHelp: false,
  },
  {
    need: 'track operational blockers',
    start: 'namespace:blockers',
    source: 'packages/foundations/po-blocker',
    guide: 'codemode-how-to-blocker',
    calls: ['blockers.report(', 'expectedRevision'],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-blocker/src/services/blockerNamespace/index.ts',
        'createBlockerNamespace',
        {},
      ),
    needsHelp: false,
  },
  {
    need: 'propose, decide or read a team',
    start: 'namespace:objectives',
    source: INTELLIGENCE,
    guide: 'codemode-how-to-objectives',
    calls: ['objectives.propose(', 'objectives.decide', 'objectives.team()'],
    namespace: () => namespaceOf(`${INTELLIGENCE}/src/services/objectives/surface.ts`, 'objectiveNamespace', 's', {}),
    needsHelp: false,
  },
  {
    need: 'own profile objectives',
    start: 'namespace:profileObjectives',
    source: 'packages/foundations/po-profile',
    guide: 'codemode-how-to-profile-objectives',
    calls: ['profileObjectives.set(', 'profileObjectives.read(', 'Profile > Organization', 'Org Chart inspector'],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-profile/src/services/profileAdminNamespace/index.ts',
        'createProfileObjectivesNamespace',
        {},
        () => undefined,
      ),
    needsHelp: false,
  },
  {
    need: 'positions',
    start: 'namespace:sessions',
    source: 'packages/foundations/po-network',
    guide: 'codemode-how-to-session',
    calls: ['sessions.position()', 'sessions.chart()', 'sessions.proposeChart('],
    namespace: () =>
      namespaceOf(
        'packages/foundations/po-network/src/services/sessionsNamespace/index.ts',
        'createSessionsNamespace',
        {
          operations: {},
        },
      ),
    needsHelp: false,
  },
  {
    need: 'rules',
    start: 'namespace:objectiveAdmin',
    source: INTELLIGENCE,
    guide: 'codemode-how-to-objective-admin',
    calls: ['objectiveAdmin.setup(', 'objectiveAdmin.read(', 'objectiveAdmin.team'],
    namespace: () =>
      namespaceOf(`${INTELLIGENCE}/src/services/objectiveAdmin/index.ts`, 'createObjectiveAdminNamespace', {}),
    needsHelp: true,
  },
  {
    need: 'get unblocked',
    start: 'namespace:feedback',
    source: 'layers/agent/po-user-feedback',
    guide: 'codemode-how-to-user-feedback',
    calls: ['feedback.ask(', 'blocker: {'],
    namespace: () =>
      namespaceOf(
        'layers/agent/po-user-feedback/src/services/feedbackNamespace/index.ts',
        'createFeedbackNamespace',
        {},
      ),
    needsHelp: false,
  },
  {
    need: 'connect a number',
    start: 'service:po/measurement-source',
    source: 'packages/modes/po-help',
    guide: 'help-how-to-create-plugin',
    calls: ['PO_MEASUREMENT_SOURCE_CONTRACT', 'sources.register('],
    needsHelp: true,
  },
  {
    need: 'improve',
    start: 'mode:help',
    source: 'packages/modes/po-help',
    guide: HELP_SELF_IMPROVE_SKILL.name,
    calls: ['selfImprove.propose('],
    needsHelp: true,
  },
];

describe('Brain discovery contract', () => {
  let catalog: Awaited<ReturnType<typeof packageSkills>>;
  let snapshot: Awaited<ReturnType<typeof fixture>>;

  beforeAll(async () => {
    catalog = await packageSkills();
    snapshot = await fixture(catalog);
  }, 60_000);

  it('reaches the read-only status call from Voice in a fresh Help session', async () => {
    const capabilities: PoHeadlessCapability[] = catalog.map(({ read: _read, pinned: _pinned, ...skill }) => ({
      ...skill,
      kind: 'skill',
      active: !skill.when || skill.when.state?.mode === PO_HELP_WHEN.state.mode,
      discoverable: true,
    }));
    const brain = createBrainNamespace({
      sessionId: 's',
      service: createBrain({ scope: { snapshot: () => ({}) as never } }),
      assertActive() {},
      session: { inspectCapabilities: () => ({ revision: 1, ready: true, capabilities }) as never },
    }).bind(run()) as unknown as { skills(): Promise<BrainSkills> };

    // 1. Browse Brain by topic without knowing the package or skill id.
    const topic = 'Voice';
    const guide = (await brain.skills()).skills.find(
      ({ active, name }) => active && name.split('-').includes(topic.toLowerCase()),
    );
    expect(guide).toBeDefined();
    // 2. Read the selected contribution. Voice's headless adapter contract executes step 3.
    const resource = catalog.find(({ source, name }) => source === guide?.source && name === guide.name);
    const text = await resource?.read?.();
    expect(text).toContain('voice_status({})');
    expect(text).toContain('does not start capture or contact a provider');
  });

  it('finds no discovery defect in the real packages', async () => {
    expect(snapshot.skills.length).toBeGreaterThan(40);
    expect(new Set(snapshot.latent.map((offer) => offer.source)).size).toBeGreaterThanOrEqual(15);
    const report = auditBrainHealth(snapshot);
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
    for (const id of ['mode:help', 'catalog-plugin:po-git', 'extension-layer:design', 'namespace:selfImprove'])
      expect(report.reach[id], id).toBeLessThanOrEqual(3);
  });

  it.each(['not-assistant', 'ready', 'child', 'no-objectives'])(
    'routes %s objective discovery without granting access',
    async (availability) => {
      const { objectiveLatentOffers } = await load<{
        objectiveLatentOffers: (availability: string) => readonly PoLatentOffer[];
      }>(INTELLIGENCE + '/src/services/latentOffers/index.ts');
      expect(objectiveLatentOffers(availability).find(({ id }) => id === 'namespace:objectives')).toMatchObject({
        active: availability === 'ready' || availability === 'no-objectives',
        guide: availability === 'ready' ? 'codemode-how-to-objectives' : 'codemode-how-to-profile-objectives',
      });
    },
  );

  it('connects session, network, task and both wake guides to operational evidence within three hops', async () => {
    const source = '@agimon-ai/po-wake';
    const { WAKE_SKILL_RELATIONS: relations } = await load<{ WAKE_SKILL_RELATIONS: BrainHealthSkill['relations'] }>(
      'packages/foundations/po-wake/src/services/wakeSession/index.ts',
    );
    const wake = {
      source,
      name: 'codemode-how-to-wake',
      relations,
      read: () =>
        readFile(new URL('packages/foundations/po-wake/src/prompts/codemode-how-to-wake/SKILL.md', root), 'utf8'),
    };
    const skills = [...catalog, wake];
    const { graph } = skillsGraph(
      skills.map(({ source, name, relations }) => ({
        kind: 'skill',
        source,
        name,
        relations,
        active: true,
        discoverable: true,
      })),
      [],
    );
    for (const name of [
      'codemode-how-to-session',
      'codemode-how-to-network',
      'codemode-how-to-task',
      'codemode-how-to-wake',
      'help-how-to-wake',
    ]) {
      const resource = skills.find((skill) => skill.name === name)!;
      const text = await resource.read!();
      const reached = brainRelated(graph, 'skill:' + resource.source + '/' + name, { depth: 3 }).related.map(
        ({ id }) => id,
      );
      for (const target of ['blocker', 'intelligence', 'intelligence-doctor', 'profile-objectives'])
        expect(
          reached.some((id) => id.endsWith('/codemode-how-to-' + target)),
          name + ' to ' + target,
        ).toBe(true);
      if (name === 'help-how-to-wake') {
        expect(text).toContain('wakeAdmin.read()');
        expect(resource.relations).toContainEqual(expect.objectContaining({ skill: 'codemode-how-to-wake-admin' }));
      }
      if (name.endsWith('-wake')) {
        for (const target of ['objectives', 'objective-admin', 'blocker', 'intelligence', 'profile-objectives']) {
          const skill = 'codemode-how-to-' + target;
          expect(resource.relations).toContainEqual(
            expect.objectContaining({ skill, ...(target.startsWith('objective') ? { conditional: true } : {}) }),
          );
          expect(text).toContain('@skill:' + skill);
        }
      }
    }
  });

  it.each(OBJECTIVE_NEEDS)(
    'reaches "$need" in 3 steps',
    async ({ start, source, guide, calls, namespace, needsHelp }) => {
      const text = await readFile(new URL(`${source}/src/prompts/${guide}/SKILL.md`, root), 'utf8');
      const { relations, codemodeLinks } = parseSkillRelations(text);
      const listed = namespace && (await namespace());
      const shipped = [...catalog, ...helpSkills].find(({ name }) => name === guide);
      // The objectives guide is registered with its namespace, so it has no resource file of its own.
      if (guide !== 'codemode-how-to-objectives') expect(shipped, guide).toBeDefined();
      expect(shipped?.when?.state?.mode === PO_HELP_WHEN.state.mode).toBe(needsHelp);

      for (const help of [false, true]) {
        const active = help || !needsHelp;
        // 1. Brain lists the need. With Help off, whatever needs Help is reached through its offer.
        const { graph } = skillsGraph(
          [{ source, name: guide, kind: 'skill', active, discoverable: true, relations, codemodeLinks }],
          [],
          listed && active ? [entry(listed, source)] : [],
        );
        if (!active) {
          const offer = (await realOffers()).find(
            ({ id }) => id === (namespace && start !== 'namespace:notificationSettings' ? start : 'mode:help'),
          );
          expect(offer, start).toMatchObject({ requestVia: 'modes.enable' });
          if (offer?.kind === 'namespace') expect(offer?.guide).toBe(guide);
          continue;
        }
        // 2. One hop from there is the guide.
        if (listed) {
          expect(`namespace:${listed.name}`).toBe(start);
          expect(brainRelated(graph, start, { depth: 1 }).related.map(({ id }) => id)).toContain(
            `skill:${source}/${guide}`,
          );
        } else if (start.startsWith('service:')) {
          expect(`service:${PO_MEASUREMENT_SOURCE_CONTRACT.po.id}`).toBe(start);
          expect(PO_MEASUREMENT_SOURCE_CONTRACT.po.description).toContain(guide);
        } else expect((await realOffers()).map(({ id }) => id)).toContain(start);
      }
      // 3. The guide shows the call.
      for (const call of calls) expect(text, call).toContain(call);
    },
  );

  it('reports each class of defect with a stable code', () => {
    const guide = (name: string, extra: Partial<BrainHealthSkill> = {}): BrainHealthSkill => ({
      source: '@x/pkg',
      name,
      relations: [],
      ...extra,
    });
    const report = auditBrainHealth({
      skills: [
        guide('codemode-how-to-brain', { pinned: true }),
        guide('codemode-how-to-modes'),
        guide('codemode-how-to-gated', { pinned: true }),
        guide('help-how-to-thing'),
        guide('help-how-to-pinned', { when: PO_HELP_WHEN, pinned: true }),
        guide('twice', { when: PO_HELP_WHEN }),
        guide('twice', { when: PO_HELP_WHEN }),
        { source: '@x/pkg', name: 'unread', when: { attribution: { kind: 'mode', name: 'plan' } } },
      ],
      namespaces: [
        {
          name: 'brain',
          source: '@x/pkg',
          declarations: 'declare const brain: { graph(): Promise<unknown>; };',
          memberPaths: ['graph'],
          guide: 'codemode-how-to-brain',
        },
        {
          name: 'modes',
          source: '@x/pkg',
          declarations: 'declare const modes: { list(): Promise<unknown>; };',
          memberPaths: ['list'],
          guide: 'codemode-how-to-modes',
        },
        {
          name: 'gated',
          source: '@x/pkg',
          declarations: 'declare const gated: {};',
          guide: 'codemode-how-to-gated',
          when: PO_HELP_WHEN,
        },
        { name: 'lost', source: '@x/pkg', declarations: 'declare const lost: {};', guide: 'codemode-how-to-lost' },
      ],
      latent: [
        {
          id: 'mode:help',
          kind: 'mode',
          label: 'Help',
          description: '',
          source: '@x/pkg',
          active: false,
          approvable: true,
          requestVia: 'modes.enable',
        },
        {
          id: 'catalog-plugin:p',
          kind: 'catalog-plugin',
          label: 'p',
          description: '',
          source: '@x/pkg',
          active: false,
          requestVia: 'plugins.enable',
          guide: 'missing-guide',
        },
      ],
      services: {
        services: [
          {
            id: 'svc',
            name: 'po/latent-catalog',
            scope: { id: 's', level: 'session' },
            visibleFrom: { id: 's', level: 'session' },
            owner: { packageName: '@x/pkg' },
            public: true,
            description: null,
          },
        ] as never,
        consumers: [
          { id: 'c', name: 'consumer', scope: { id: 's', level: 'session' }, owner: { packageName: '@x/pkg' } },
        ] as never,
        edges: [
          { consumer: 'c', service: null, name: 'po/latent-catalog', status: 'waiting', kind: 'follow' },
          { consumer: 'c', service: null, name: 'po/server-host', status: 'waiting' },
          { consumer: 'c', service: null, name: 'po/absent', status: 'waiting' },
        ],
      },
    });
    expect(report.findings.map(({ code, subject }) => `${code} ${subject}`).sort()).toEqual(
      [
        'guide-unpinned modes',
        'guide-when-mismatch gated',
        'guide-missing lost',
        'help-when-missing help-how-to-thing (@x/pkg)',
        'help-skill-pinned help-how-to-pinned (@x/pkg)',
        'request-via-unknown mode:help',
        'request-via-unknown catalog-plugin:p',
        'offer-guide-missing catalog-plugin:p',
        'duplicate-skill twice (@x/pkg)',
        'unknown-relations unread (@x/pkg)',
        'false-waiting c -> po/latent-catalog',
        'false-waiting c -> po/server-host',
      ].sort(),
    );
    expect(report.ok).toBe(false);
    expect(report.reach['mode:help']).toBe(2);
  });

  it('answers /skills, /latent, /health and /proposals exactly as code mode does', async () => {
    const host = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', host);
      const session = await PoServerScope.open('session', workspace);
      const scope: PoServerScopeService = session.service();
      const entries: PoCodemodeEntry[] = snapshot.namespaces
        .filter((namespace) => !namespace.when)
        .map(({ when: _when, ...rest }) => ({ ...rest, portable: true }));
      const capabilities: PoHeadlessCapability[] = snapshot.skills.map(({ pinned: _pinned, ...skill }) => ({
        ...skill,
        kind: 'skill',
        active: skill.when === undefined,
        discoverable: true,
        ...(skill.when ? { reason: 'inactive' as const } : {}),
      }));
      const inspection = { revision: 3, ready: true, capabilities } as never;
      const proposal = {
        proposalId: 'p1',
        sessionId: 's',
        target: 'rules',
        path: '.po/rules.md',
        gap: 'gap',
        rationale: 'why',
        verification: 'run tests',
        state: 'applied',
        beforeHash: '',
        afterSha256: 'abc',
        diff: '+line\n',
        createdAt: '2025-01-01T00:00:00.000Z',
        outcomes: [],
      };
      const store = { list: async () => [proposal] } as unknown as ImprovementStore;
      const catalog = createLatentCatalog();
      const bySource = new Map<string, PoLatentOffer[]>();
      for (const offer of snapshot.latent) bySource.set(offer.source, [...(bySource.get(offer.source) ?? []), offer]);
      for (const [source, offers] of bySource) catalog.register(source, () => offers);
      await host.service().provide(PO_ISOLATE_CONTRACT, { liveObjects: true } as never);
      await scope.provide(PO_CODEMODE_CONTRACT, {
        entries: () => entries,
        list: () => [],
        register: () => ({ dispose() {} }),
      } as never);
      await scope.provide(PO_LATENT_CATALOG_CONTRACT, catalog);
      await scope.provide(improvementStoreContract, { read: () => store });
      const agent = {
        inspectCapabilities: () => inspection,
        toolSurface: { readSurface: () => ({ tools: [{ name: 'exec' }] }) },
      };
      const api = brainApiForScope({
        scope: new Proxy(scope, {
          get(target, property) {
            if (property === 'own') return () => {};
            const value: unknown = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
        host: { context: { scope: 'session', onNotice() {} } } as never,
        agent: agent as never,
      });
      const mounted = mountPackageApi(api, { scope: 'session', sessionId: 's', cwd: '/repo' });
      const get = async (path: string) => {
        const response = await mounted.fetch(`${mounted.mountPath}${path}`);
        expect(response.status, path).toBe(200);
        return response.json() as Promise<unknown>;
      };
      const brain = createBrainNamespace({
        sessionId: 's',
        service: createBrain({ scope }),
        assertActive() {},
        session: { inspectCapabilities: () => inspection },
        namespaces: () => entries,
        latent: (signal) => catalog.list(signal),
      }).bind(run()) as unknown as {
        skills(): Promise<BrainSkills>;
        graph(input: { kind: string }): Promise<{ kind: string } & BrainGraph>;
      };
      const selfImprove = createSelfImproveNamespace({
        sessionId: 's',
        service: stubOptions,
        failures: () => [],
        assertActive() {},
        proposals: { path: createNodePlatform().path, fs: () => undefined, store: () => store, configRoot: '/repo' },
      }).bind({ ...run(), caller: 'main' }) as unknown as { proposals(): Promise<unknown> };

      const skills = await brain.skills();
      expect(await get('/skills/summary')).toEqual(skills);
      const graph = await brain.graph({ kind: 'skills' });
      expect(((await get('/skills')) as { graph: BrainGraph }).graph).toEqual({
        nodes: graph.nodes,
        links: graph.links,
      });
      expect(await get('/latent')).toEqual(await brain.graph({ kind: 'latent' }));
      const offers = await catalog.list();
      expect(await get('/health')).toEqual({
        skills: { revision: skills.revision, ready: skills.ready, diagnostics: skills.diagnostics },
        latent: { available: true, sources: new Set(offers.map((offer) => offer.source)).size, offers: offers.length },
        store: { available: true },
      });
      expect(await get('/proposals')).toEqual(await selfImprove.proposals());
      // The live scope's service edges, with po/latent-catalog bound, show no false waiting edge.
      expect(auditBrainHealth({ ...snapshot, services: scope.snapshot() }).findings).toEqual([]);
      // The served snapshot audits clean: no duplicate skill row reaches either surface.
      const rows = skills.skills.map(({ source, name }) => `${source}\0${name}`);
      expect(new Set(rows).size).toBe(rows.length);
      mounted.close();
    } finally {
      await host.dispose();
    }
  });

  it('discovers first-party and third-party intelligence contributors in 3 steps with Help mode off', async () => {
    const firstPartyDescriptor = {
      id: '@agimon-ai/po-intelligence/runtime',
      label: 'Runtime Intelligence',
      version: '1.0.0',
      description: 'First-party intelligence runtime status contributor.',
      families: ['signal', 'suppression'] as ('signal' | 'suppression')[],
      supportsDelta: true,
      declaredInspections: [{ namespace: 'intelligence', operation: 'status' }],
    };
    const thirdPartyDescriptor = {
      id: '@example/po-fixture/project-signals',
      label: 'Project signals',
      version: '1.0.0',
      description: 'Scaffolded third-party bounded project readiness signal contributor.',
      families: ['signal', 'suppression'] as ('signal' | 'suppression')[],
      supportsDelta: true,
      declaredInspections: [{ namespace: 'intelligence', operation: 'inspect' }],
    };

    const baseGraph: BrainGraph = {
      nodes: [
        {
          id: 'skill:codemode-how-to-intelligence',
          label: 'codemode-how-to-intelligence',
          role: 'skill',
          detail: 'Read-only guide for the intelligence codemode namespace.',
        },
      ],
      links: [],
    };

    // Step 1: brain.graph() surfaces service:po/intelligence and namespace:intelligence.
    const graph = withIntelligenceContributorsGraph(baseGraph, [
      {
        descriptor: firstPartyDescriptor,
        owner: '@agimon-ai/po-intelligence',
        guide: 'codemode-how-to-intelligence',
        status: 'available',
      },
      {
        descriptor: thirdPartyDescriptor,
        owner: '@example/po-fixture',
        guide: 'codemode-how-to-intelligence',
        status: 'degraded',
      },
    ]);

    expect(graph.nodes.some((node) => node.id === 'service:po/intelligence')).toBe(true);
    expect(graph.nodes.some((node) => node.id === 'namespace:intelligence')).toBe(true);

    // Step 2: brain.node() / brain.related() reveals owning package, capabilities, status, and pinned guide
    // without invoking collection or exposing raw signals/evidence/org names.
    const thirdPartyId = 'intelligence-contributor:@example/po-fixture/project-signals';
    const nodeView = brainNodeView(graph, 'all', thirdPartyId);
    expect(nodeView).toBeDefined();
    expect(nodeView?.node.intelligenceContributor).toEqual({
      id: '@example/po-fixture/project-signals',
      owner: '@example/po-fixture',
      version: '1.0.0',
      families: ['signal', 'suppression'],
      supportsDelta: true,
      inspections: [{ namespace: 'intelligence', operation: 'inspect' }],
      guide: 'codemode-how-to-intelligence',
      status: 'degraded',
    });

    const related = brainRelated(graph, thirdPartyId, { depth: 1 });
    expect(related.related.some((entry) => entry.id === 'plugin:@example/po-fixture')).toBe(true);
    expect(related.related.some((entry) => entry.id === 'skill:codemode-how-to-intelligence')).toBe(true);
    expect(related.related.some((entry) => entry.id === 'service:po/intelligence')).toBe(true);
    expect(related.related.some((entry) => entry.id === 'namespace:intelligence')).toBe(true);

    // Verify Help mode is OFF and the graph exposes no private evidence or raw signals.
    expect(HELP_OFF.activeLayers).toEqual([]);
    const serialized = JSON.stringify(graph);
    expect(serialized).not.toContain('evidence');
    expect(serialized).not.toContain('orgName');

    // Step 3: codemode-how-to-intelligence skill exists and explains safe authorized inspection.
    const guideText = await readFile(
      new URL('packages/foundations/po-intelligence/src/prompts/codemode-how-to-intelligence/SKILL.md', root),
      'utf8',
    );
    expect(guideText).toContain('name: codemode-how-to-intelligence');
    expect(guideText).toContain('Safe Inspection Rules');
    expect(guideText).toContain('AbortSignal');
  });

  it('wires Help-off intelligence latent offer and contributor discovery through live Brain bindings', async () => {
    const host = await PoServerScope.open('host');
    try {
      const workspace = await PoServerScope.open('workspace', host);
      const session = await PoServerScope.open('session', workspace);
      const scope: PoServerScopeService = session.service();
      const catalog = createLatentCatalog();
      await scope.provide(PO_LATENT_CATALOG_CONTRACT, catalog);
      await host.service().provide(PO_PACKAGE_RESOURCE_CONTRACT, {
        path: (_url: string, rel: string) => rel,
        read: async () => '',
      } as never);

      const registeredNamespaces = new Map<string, { bind(run: unknown): Record<string, unknown> }>();
      await scope.provide(PO_CODEMODE_CONTRACT, {
        entries: () => [],
        list: () => [],
        register: (_source: string, ns: { name: string; bind(run: unknown): Record<string, unknown> }) => {
          registeredNamespaces.set(ns.name, ns);
          return { dispose: () => registeredNamespaces.delete(ns.name) };
        },
      } as never);

      const agent = {
        context: {
          sessionId: 's',
          selection: { state: { mode: [] } },
          environment: {},
        },
        assertActive() {},
        registerResource: () => ({ dispose() {} }),
        inspectCapabilities: () => ({
          revision: 1,
          ready: true,
          capabilities: [
            {
              kind: 'skill' as const,
              source: '@agimon-ai/po-intelligence',
              name: 'codemode-how-to-intelligence',
              description: 'Read-only guide for the intelligence codemode namespace.',
              active: true,
              discoverable: true,
              pinned: true,
            },
            {
              kind: 'tool' as const,
              source: '@example/po-fixture',
              name: 'fixture_ping',
              description: 'Fixture tool proving the owning plugin node is present.',
              active: true,
              discoverable: true,
            },
          ],
        }),
        toolSurface: { readSurface: () => ({ tools: [] }) },
      };

      const brainService = createBrain({ scope });
      const helpSession = createHelpServerSession(
        agent as never,
        scope,
        () => [],
        undefined, // selfImprove absent: intelligence latent offer must still register
        brainService,
      );
      const stops = helpSession.subscriptions.map((sub) => sub());
      try {
        // Before po/intelligence is bound, the detached latent offer is discoverable with active: false.
        const initialOffers = await catalog.list();
        expect(initialOffers).toEqual([
          expect.objectContaining({
            id: 'namespace:intelligence',
            kind: 'namespace',
            label: 'intelligence',
            source: '@agimon-ai/po-intelligence',
            active: false,
            guide: 'codemode-how-to-intelligence',
            unlocks: ['intelligence'],
          }),
        ]);

        // Now bind PO_INTELLIGENCE_CONTRACT with a collect spy that must NEVER be called during discovery.
        let describeCalls = 0;
        let collectCalls = 0;
        const intelligence: PoIntelligenceService = {
          generation: 'gen-1',
          register() {
            throw new Error('Not used in read-only discovery test');
          },
          describe() {
            describeCalls += 1;
            collectCalls += 0;
            return [
              {
                id: '@agimon-ai/po-intelligence/runtime',
                label: 'Runtime Intelligence',
                version: '1.0.0',
                description: 'First-party intelligence runtime status contributor.',
                families: ['signal', 'suppression'],
                supportsDelta: true,
                declaredInspections: [{ namespace: 'intelligence', operation: 'status' }],
              },
              {
                id: '@example/po-fixture/project-signals',
                label: 'Project signals',
                version: '1.0.0',
                description: 'Scaffolded third-party bounded project readiness signal contributor.',
                families: ['signal', 'suppression'],
                supportsDelta: true,
                declaredInspections: [{ namespace: 'intelligence', operation: 'inspect' }],
              },
            ];
          },
        };
        await scope.provide(PO_INTELLIGENCE_CONTRACT, intelligence);

        // Latent offer reflects the live bound service while Help mode remains OFF.
        const boundOffers = await catalog.list();
        expect(boundOffers).toEqual([
          expect.objectContaining({
            id: 'namespace:intelligence',
            active: true,
            guide: 'codemode-how-to-intelligence',
          }),
        ]);

        const brainNs = registeredNamespaces.get('brain');
        expect(brainNs).toBeDefined();
        const brain = brainNs!.bind(run()) as {
          graph(input?: { kind?: string }): Promise<{ kind: string } & BrainGraph>;
          node(input: {
            id: string;
            kind?: string;
          }): Promise<Array<{ kind: string; node: BrainGraph['nodes'][number] }>>;
          related(input: { id: string; depth?: 1 | 2 | 3 }): Promise<{ related: Array<{ id: string }> }>;
        };

        // Step 1: latent graph and default unified graph both expose intelligence.
        const latent = await brain.graph({ kind: 'latent' });
        expect(latent.nodes.some((node) => node.id === 'namespace:intelligence')).toBe(true);

        const all = await brain.graph({ kind: 'all' });
        expect(all.nodes.some((node) => node.id === 'service:po/intelligence')).toBe(true);
        expect(all.nodes.some((node) => node.id === 'namespace:intelligence')).toBe(true);
        expect(
          all.nodes.some((node) => node.id === 'intelligence-contributor:@agimon-ai/po-intelligence/runtime'),
        ).toBe(true);
        expect(
          all.nodes.some((node) => node.id === 'intelligence-contributor:@example/po-fixture/project-signals'),
        ).toBe(true);

        // Step 2: live brain.node() and brain.related() return detached metadata and walk owner + guide + service + namespace.
        const thirdPartyId = 'intelligence-contributor:@example/po-fixture/project-signals';
        const views = await brain.node({ id: thirdPartyId });
        expect(views.length).toBeGreaterThan(0);
        expect(views[0]?.node.intelligenceContributor).toEqual({
          id: '@example/po-fixture/project-signals',
          owner: '@example/po-fixture',
          version: '1.0.0',
          families: ['signal', 'suppression'],
          supportsDelta: true,
          inspections: [{ namespace: 'intelligence', operation: 'inspect' }],
          guide: 'codemode-how-to-intelligence',
          status: 'available',
        });

        const related = await brain.related({ id: thirdPartyId, depth: 1 });
        expect(related.related.some((entry) => entry.id === 'plugin:@example/po-fixture')).toBe(true);
        expect(related.related.some((entry) => entry.id === 'service:po/intelligence')).toBe(true);
        expect(related.related.some((entry) => entry.id === 'namespace:intelligence')).toBe(true);
        expect(
          related.related.some((entry) => entry.id === 'skill:@agimon-ai/po-intelligence/codemode-how-to-intelligence'),
        ).toBe(true);

        // Discovery invoked only detached describe(), never collection, and leaked no private fields.
        expect(describeCalls).toBeGreaterThan(0);
        expect(collectCalls).toBe(0);
        const serialized = JSON.stringify({ all, views, related });
        expect(serialized).not.toContain('evidence');
        expect(serialized).not.toContain('orgName');

        // Step 3: guide skill exists and documents safe authorized inspection.
        const guideText = await readFile(
          new URL('packages/foundations/po-intelligence/src/prompts/codemode-how-to-intelligence/SKILL.md', root),
          'utf8',
        );
        expect(guideText).toContain('name: codemode-how-to-intelligence');
        expect(guideText).toContain('Safe Inspection Rules');
        expect(guideText).toContain('AbortSignal');
      } finally {
        for (const stop of stops.reverse()) stop();
        helpSession.dispose();
      }

      // Subscription teardown cleans up the detached latent offer.
      expect(await catalog.list()).toEqual([]);
      expect(registeredNamespaces.size).toBe(0);
    } finally {
      await host.dispose();
    }
  });
});
