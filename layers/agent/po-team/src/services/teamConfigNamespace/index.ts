import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { parseAgentSave, parseAgentRef, parseSettingsEdit, type TeamConfig } from '../teamConfig';
import type { TeamConfigNamespaceOptions } from './type';

const DECLARATIONS = `interface TeamAgentSummary {
  name: string;
  description: string;
  source: 'plugin' | 'user' | 'project';
  path: string;
  /** User and workspace files can be saved and removed; plugin agents are read-only. */
  editable: boolean;
  model?: string;
  modelFrom?: 'agent file' | 'agent setting' | 'team default' | 'pi settings';
  /** false: this host is not signed in to model, so runs take the next model down the list. */
  available?: false;
  thinking?: string;
  tools?: string[];
}
interface TeamAgentDetail extends TeamAgentSummary {
  /** The whole markdown file: frontmatter (name, description, model, thinking, tools) then the prompt. */
  content: string;
}
interface TeamAgentWriteResult {
  scope: 'user' | 'workspace';
  name: string;
  path: string;
  /** saveAgent: false when another definition still shadows this file. removeAgent: true when another one now answers. */
  visible: boolean;
}
interface TeamSettingsValues {
  model?: string;
  thinking?: string;
  fallbackModels?: string[];
  excludeTools?: string[];
  agents?: Record<string, { model?: string; thinking?: string }>;
}
interface TeamSettingsView {
  /** What this session runs with: Global, then host, then workspace. */
  effective: TeamSettingsValues;
  host: { path: string; values: TeamSettingsValues };
  workspace?: { path: string; values: TeamSettingsValues };
}
interface TeamSettingsWriteResult {
  scope: 'host' | 'workspace';
  path: string;
  values: TeamSettingsValues;
  appliesTo: 'new sessions';
}
/** scope 'global' writes nothing: a host cannot sign as the person. Hand them this to paste. */
interface TeamGlobalDraft {
  scope: 'global';
  applied: false;
  /** Keys to add or change, as YAML. Empty when the change only removes keys. */
  yaml: string;
  /** Dotted keys to delete. */
  remove: string[];
  where: string;
}
declare const teamConfig: {
  /** Every agent this session can delegate to, with where its model comes from. */
  agents(): Promise<TeamAgentSummary[]>;
  /** One agent with its whole file. */
  agent(input: { name: string }): Promise<TeamAgentDetail>;
  /** Write a whole agent file at user (~/.agents) or workspace scope. Asks the person. */
  saveAgent(input: { scope: 'user' | 'workspace'; name: string; content: string }): Promise<TeamAgentWriteResult>;
  /** Delete a user or workspace agent file. Asks the person. */
  removeAgent(input: { scope: 'user' | 'workspace'; name: string }): Promise<TeamAgentWriteResult>;
  /** Team settings in this session and in each config.yaml layer. */
  settings(): Promise<TeamSettingsView>;
  /** Defaults for every subagent. null clears a key. Asks the person, except 'global', which only drafts. */
  setDefaults(input: {
    scope: 'host' | 'workspace' | 'global';
    model?: string | null;
    thinking?: string | null;
    fallbackModels?: string[] | null;
    excludeTools?: string[] | null;
  }): Promise<TeamSettingsWriteResult | TeamGlobalDraft>;
  /** One agent's model and thinking, ahead of its file and the defaults. null clears a key. Asks the person, except 'global'. */
  setAgentModel(input: {
    scope: 'host' | 'workspace' | 'global';
    agent: string;
    model?: string | null;
    thinking?: string | null;
  }): Promise<TeamSettingsWriteResult | TeamGlobalDraft>;
};`;

/** Approval cards hold bounded text: title 120, summary 600, detail value 300. */
// safety-cap: approval card bounded text
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const field = (input: unknown, key: string): unknown =>
  input && typeof input === 'object' ? (input as Record<string, unknown>)[key] : undefined;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const AGENT_REACH = (t: NonNullable<TeamConfigNamespaceOptions['translate']>): Record<string, string> => ({
  user: t('team.approval.userReach', 'Subagents in every workspace you open can use it'),
  workspace: t('team.approval.workspaceReach', 'Subagents in every session of this repository can use it'),
});
const SETTINGS_REACH = (t: NonNullable<TeamConfigNamespaceOptions['translate']>): Record<string, string> => ({
  host: t('team.approval.hostReach', 'New sessions on this Po host use it'),
  workspace: t('team.approval.repositoryReach', 'New sessions in this repository use it'),
});
const reviewFields = (input: unknown) => {
  const rows = (field(input, '_teamApprovalDetails') as { label: string; value: string }[] | undefined) ?? [];
  const content = rows
    .filter((row) => row.value.length > 300)
    .map((row) => `${row.label}: ${row.value}`)
    .join('\n');
  if (content.length > 65_536) throw new Error('Team approval content exceeds 65536 characters.');
  return {
    details: rows.map((row) => ({ ...row, value: clip(row.value, 300) })),
    ...(content ? { content } : {}),
  };
};

/** Every write changes what later sessions run with, so the person approves each one. */
export function createTeamConfigApproval(
  t: NonNullable<TeamConfigNamespaceOptions['translate']>,
): Readonly<Record<string, PoApprovalPolicy>> {
  return {
    saveAgent: {
      requirement: 'human',
      resolve: ([input]) => [parseAgentSave(input)],
      describe: (input) => {
        const { scope, name, content } = parseAgentSave(input);
        return {
          source: t('team.approval.source', 'Team'),
          title: clip(t('team.approval.saveTitle', 'Save the {scope} agent "{name}"', { scope, name }), 120),
          summary: t('team.approval.saveSummary', '{reach}. Writes the whole agent file below.', {
            reach: AGENT_REACH(t)[scope]!,
          }),
          ...reviewFields(input),
          content,
        };
      },
    },
    removeAgent: {
      requirement: 'human',
      resolve: ([input]) => [parseAgentRef(input)],
      describe: (input) => {
        const { scope, name } = parseAgentRef(input);
        return {
          source: t('team.approval.source', 'Team'),
          title: clip(t('team.approval.removeTitle', 'Remove the {scope} agent "{name}"', { scope, name }), 120),
          summary: t(
            'team.approval.removeSummary',
            'Deletes this agent file. Any definition that answers afterwards is listed below.',
          ),
          ...reviewFields(input),
        };
      },
    },
    setDefaults: {
      requirement: 'human',
      applies: (input) => field(input, 'scope') !== 'global',
      resolve: ([input]) => [parseSettingsEdit(input, false).input],
      describe: (input) => {
        const scope = text(parseSettingsEdit(input, false).input.scope);
        return {
          source: t('team.approval.source', 'Team'),
          title: clip(t('team.approval.defaultsTitle', 'Change Team defaults ({scope})', { scope }), 120),
          summary: clip(
            t('team.approval.defaultsSummary', '{reach}. Changes the listed Team defaults.', {
              reach: SETTINGS_REACH(t)[scope] ?? t('team.approval.newSessions', 'New sessions use it'),
            }),
            600,
          ),
          ...reviewFields(input),
        };
      },
    },
    setAgentModel: {
      requirement: 'human',
      applies: (input) => field(input, 'scope') !== 'global',
      resolve: ([input]) => [parseSettingsEdit(input, true).input],
      describe: (input) => {
        const parsed = parseSettingsEdit(input, true).input;
        const scope = text(parsed.scope);
        return {
          source: t('team.approval.source', 'Team'),
          title: clip(
            t('team.approval.modelTitle', 'Set the model for "{agent}" ({scope})', {
              agent: text(parsed.agent),
              scope,
            }),
            120,
          ),
          summary: clip(
            t('team.approval.modelSummary', '{reach}, ahead of the agent file and the Team defaults.', {
              reach: SETTINGS_REACH(t)[scope] ?? t('team.approval.newSessions', 'New sessions use it'),
            }),
            600,
          ),
          ...reviewFields(input),
        };
      },
    },
  };
}

export const TEAM_CONFIG_APPROVAL = createTeamConfigApproval((_key, fallback, vars) => formatMessage(fallback, vars));

const WRITES = new Set(Object.keys(TEAM_CONFIG_APPROVAL));

/** Help mode only: read and change Team agents and settings. Writes ask the person and run for the main agent. */
export function createTeamConfigNamespace(options: TeamConfigNamespaceOptions): PoCodemodeNamespace {
  const t: NonNullable<TeamConfigNamespaceOptions['translate']> =
    options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  return {
    name: 'teamConfig',
    guide: 'help-how-to-team',
    access: {
      caller: 'main',
      effect: 'read',
      members: Object.fromEntries([...WRITES].map((member) => [member, { effect: 'write' as const }])),
    },
    summary:
      'Help mode only: list, read, save and remove Team agent files, and read or set Team defaults and per-agent models in host or workspace config.yaml, or draft Global YAML. The person approves every write. Load help-how-to-team first.',
    portable: true,
    declarations: DECLARATIONS,
    approval: Object.fromEntries(
      Object.entries(createTeamConfigApproval(t)).map(([member, policy]) => [
        member,
        {
          ...policy,
          async resolve(args: readonly unknown[]) {
            const [input] = await policy.resolve!(args);
            return [
              {
                ...(input as Record<string, unknown>),
                _teamApprovalDetails: await options.config.approvalDetails(member, input, t),
              },
            ];
          },
        },
      ]),
    ),
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('teamConfig belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (member: string) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This code-mode run is over.');
        options.assertAvailable();
        if (WRITES.has(member) && run.caller !== 'main') throw new Error(`teamConfig.${member} needs the main agent.`);
      };
      const members: Record<string, unknown> = Object.create(null);
      for (const name of [
        'agents',
        'agent',
        'saveAgent',
        'removeAgent',
        'settings',
        'setDefaults',
        'setAgentModel',
      ] as (keyof TeamConfig)[]) {
        members[name] = async (input?: unknown) => {
          check(name);
          const result = await (options.config[name] as (input?: unknown) => Promise<unknown>)(input);
          // A finished write is reported as done even if Help mode closed meanwhile.
          if (!WRITES.has(name)) check(name);
          return JSON.parse(JSON.stringify(result ?? null)) as unknown;
        };
      }
      return members;
    },
  };
}
