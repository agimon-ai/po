import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { TEAM_ERROR_CODES } from '../../dataTypes/teamErrors';
import { STEER_WARNING } from '../../schemas/team/intercom';
import type { AwaitedInlineResult } from '../awaitedInlineRun/type';
import { readActiveTeamSnapshot } from '../teamSnapshot';
import type { TeamNamespaceOptions, TeamRun } from './type';

const declarations = (portable: boolean) => `interface TeamMember {
  name: string;
  role: 'main' | 'subagent';
  agent?: string;
  inline?: boolean;
  runId?: string;
  task?: { id: string; subject: string };
}
interface TeamRun {
  runId: string;
  agent?: string;
  identity?: string;
  status?: string;
  startedAt?: number;
  updatedAt?: number;
  runtime?: string;
  native?: boolean;
  summary?: string;
  error?: string;
  tokens?: number;
  cost?: number;
  toolCount?: number;
}
interface TeamAgent {
  name: string;
  source: string;
  description: string;
  runtime: string;
  model?: string;
  fallbackModels?: string[];
  tools?: string[];
  writeCapable?: boolean;
}
interface TeamSpawn {
  outcomes: {
    agent: string; task: string; childIndex: number; runId?: string; model?: string;
    identity?: string; inline?: boolean; pid?: number; error?: string; warning?: string;
  }[];
}
interface TeamJob extends TeamRun {
  inline?: boolean; purpose?: 'background-review'; task?: string; cwd?: string;
  activityState?: string; attentionReason?: string; currentTool?: string;
  sessionFile?: string; transcriptPath?: string; promptWithheld?: boolean;
}
type TeamJson = string | number | boolean | null | TeamJson[] | { [key: string]: TeamJson };
interface TeamRunStatus {
  version?: 1; runId: string; operationId?: string; agent: string; task?: string; cwd?: string; model?: string;
  inlineAgent?: { systemPrompt: string; tools?: string[] };
  state: 'queued' | 'running' | 'complete' | 'completed' | 'failed' | 'paused' | 'stopped';
  startedAt: number; lastUpdate: number; endedAt?: number; fanoutIndex?: number; internal?: boolean;
  runtime?: string; activityState?: string; attentionReason?: string; error?: string; summary?: string;
  sessionFile?: string; transcriptPath?: string; systemPromptPath?: string; systemPromptMode?: 'append' | 'replace';
  tools?: string[]; excludeTools?: string[]; noTools?: boolean; tokens?: number; cost?: number;
  currentTool?: string; toolCount?: number; recentTools?: TeamJson[]; recentOutput?: TeamJson[];
}
type TeamStatusDetails =
  | { fleet: TeamJob[] }
  | { runs: TeamJob[] }
  | { runId: string; status?: TeamRunStatus }
  | { status: { runId: string; runDir?: string; resultPath?: string; claimed: boolean; status?: TeamRunStatus } }
  | { transcript: { runId: string } };
interface TeamDelivery {
  state: 'held' | 'delivered'; delivered: boolean; heldAtAdmission?: string;
  messageId: string; to: string; sender: string;
}
interface TeamToolResult<Details> {
  text: string;
  details: Details;
}
type AgentScope = 'user' | 'project' | 'both';
declare const team: {
  /** Native team members in this session, not peer sessions. */
  members(): ${portable ? 'Promise<TeamMember[]>' : 'TeamMember[]'};
  /** Finished runs drop off 10 minutes after acknowledgement. */
  runs(): ${portable ? 'Promise<TeamRun[]>' : 'TeamRun[]'};
  /**
   * Await one inline agent. Inherits bounded foreground code mode, not delegation or intercom. Never rejects.
   * Pass resumeRunId (and no systemPrompt) to continue a finished team.run on its own conversation, such as after a
   * timeout or for a quick re-check; start a new run for an unbiased second opinion. Main agent only.
   */
  run(input: { systemPrompt?: string; task: string; resumeRunId?: string; model?: string; timeoutMs?: number }): Promise<{
    runId?: string; status: 'completed' | 'failed' | 'stopped'; output: string; error?: string;
  }>;
  /** Await the agent catalog or one matching agent. Main agent only, like every member below. */
  agents(input?: { name?: string; cwd?: string; scope?: AgentScope }): Promise<TeamAgent[]${portable ? '' : ' & TeamToolResult<{ agents: TeamAgent[] } | { agent: TeamAgent }>'}>;
  /** Start persistent background runs. Each completion arrives later as a message: end the turn rather than polling. */
  start(input: {
    /** context: 'fresh' (default) starts clean; 'fork' copies this conversation so the child knows what you know. */
    requests: { agent: string; task: string; inlineAgent?: { systemPrompt: string; tools?: string[] }; cwd?: string; model?: string; context?: 'fresh' | 'fork' }[];
    concurrency?: number;
    artifacts?: boolean;
    scope?: AgentScope;
  }): Promise<TeamToolResult<TeamSpawn | { spawn: TeamSpawn; started: number; failed: number }>>;
  /** Await detailed status for the fleet or one run. Optionally include up to 500 transcript lines for one run. */
  status(input?: { id?: string; transcriptLines?: number }): Promise<TeamToolResult<TeamStatusDetails>>;
  /** Send a run its next step. A finished or timed-out run resumes on its own conversation. ${STEER_WARNING} */
  steer(input: { id: string; message: string }): Promise<TeamToolResult<{ runId?: string; steer: { requestId: string; index: number; state: 'delivered' | 'failed' | 'pending' | 'resumed'; message: string } }>>;
  stop(input: { id: string; reason?: string }): Promise<TeamToolResult<{ runId?: string; control: { requestId: string } }>>;
  /** Queue a result, blocker or decision. urgent: true steers. ${STEER_WARNING} */
  send(input: { to: string; message: string; urgent?: boolean }): Promise<TeamToolResult<TeamDelivery | { deliveryId: string; lane: 'queue' | 'urgent'; to: string; toName: string; sender: string }>>;
  /** Queue a question. urgent: true steers. ${STEER_WARNING} */
  ask(input: { to: string; message: string; urgent?: boolean }): Promise<TeamToolResult<TeamDelivery & { requestId: string }>>;
  /** Queue a reply. urgent: true steers. ${STEER_WARNING} */
  reply(input: { requestId: string; message: string; urgent?: boolean }): Promise<TeamToolResult<{ requestId: string; to: string; sender: string }>>;
  /** Questions waiting for your reply. */
  pending(): Promise<TeamToolResult<{ pending: { id: string; from: string }[] }>>;
};`;

/** Each member forwards to one action of the session's `subagent` or `intercom` tool. */
const TOOL_MEMBERS = {
  agents: ['subagent', 'agents'],
  start: ['subagent', 'run'],
  status: ['subagent', 'status'],
  steer: ['subagent', 'steer'],
  stop: ['subagent', 'stop'],
  send: ['intercom', 'send'],
  ask: ['intercom', 'ask'],
  reply: ['intercom', 'reply'],
  pending: ['intercom', 'pending'],
} as const;

/** Session-owned team state, awaited inline runs, and the `subagent` and `intercom` actions for code mode. */
export function createTeamNamespace(options: TeamNamespaceOptions, portable = false): PoCodemodeNamespace {
  return {
    name: 'team',
    // Subagents inherit the session's mode ceiling (Plan stays read-only), so starting and steering them is session state.
    access: {
      caller: 'main',
      effect: 'session',
      members: {
        members: { effect: 'read' },
        runs: { effect: 'read' },
        agents: { effect: 'read' },
        status: { effect: 'read' },
        pending: { effect: 'read' },
      },
    },
    summary:
      'List tracked runs with await team.runs() or native members with await team.members(). Use await team.agents() for the catalog or await team.status() for details. Start, steer and stop subagents, message members or await team.run() inline. Use sessions for peer coordination.',
    declarations: declarations(portable),
    errorCodes: TEAM_ERROR_CODES,
    ...(portable ? { portable: true } : { sync: ['members', 'runs'] }),
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Team namespace belongs to another session.');
      let disposed = false;
      const lifetime = new AbortController();
      const signal = AbortSignal.any([run.signal, lifetime.signal, ...(options.signal ? [options.signal] : [])]);
      const active = new Set<Promise<AwaitedInlineResult>>();
      run.onDispose(async () => {
        disposed = true;
        lifetime.abort(new Error('Team code-mode run is disposed.'));
        await Promise.all(active);
      });
      const check = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Team code-mode run is disposed.');
        options.assertAvailable();
      };
      const members: Record<string, unknown> = Object.create(null);
      const snapshotMember = (read: () => unknown) => (portable ? async () => read() : read);
      const readMembers = () => {
        check();
        const snapshot = JSON.parse(JSON.stringify(readActiveTeamSnapshot(options.channel)?.members ?? []));
        check();
        return snapshot;
      };
      const readRuns = () => {
        check();
        const runs = options.jobs.list().map((job): TeamRun => ({
          runId: job.runId,
          agent: job.agent,
          identity: job.identity,
          status: job.status,
          startedAt: job.startedAt,
          updatedAt: job.updatedAt,
          runtime: job.runtime,
          native: job.native,
          summary: job.summary,
          error: job.error,
          tokens: job.tokens,
          cost: job.cost,
          toolCount: job.toolCount,
        }));
        const snapshot = JSON.parse(JSON.stringify(runs));
        check();
        return snapshot;
      };
      members.members = snapshotMember(readMembers);
      members.runs = snapshotMember(readRuns);
      members.run = (input: unknown): Promise<AwaitedInlineResult> => {
        const pending = (async (): Promise<AwaitedInlineResult> => {
          try {
            if (run.caller !== 'main')
              throw new Error('team.run is for the main agent only. Report your result to the main agent instead.');
            check();
            if (!options.run) throw new Error('Awaited inline agents are unavailable on this host.');
            return JSON.parse(JSON.stringify(await options.run(input, signal)));
          } catch (error) {
            return {
              status: signal.aborted ? 'stopped' : 'failed',
              output: '',
              error: error instanceof Error ? error.message : String(error),
            };
          }
        })();
        active.add(pending);
        void pending.finally(() => active.delete(pending));
        return pending;
      };
      let calls = 0;
      for (const [member, [tool, action]] of Object.entries(TOOL_MEMBERS)) {
        members[member] = async (input: unknown = {}): Promise<{ text: string; details?: unknown } | unknown[]> => {
          if (run.caller !== 'main') throw new Error(`team.${member} is for the main agent only.`);
          check();
          if (!options.callTool) throw new Error(`team.${member} is unavailable on this host.`);
          if (typeof input !== 'object' || input === null || Array.isArray(input))
            throw Object.assign(new Error(`team.${member} takes one object argument.`), {
              code: 'member/invalid_args',
              ran: false,
            });
          // A distinct id per call: intercom treats a repeated id as a retry and would not deliver again.
          signal.throwIfAborted();
          // Remote admission verifies the member against the exact foreground tool invocation.
          const result = await options.callTool(
            tool,
            { ...input, action },
            `${run.toolCallId}:team:${++calls}`,
            member === 'start' ? (run.operationSignal ?? signal) : signal,
          );
          const text = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
          if (result.isError) throw new Error(text || `team.${member} failed.`);
          const detached = JSON.parse(
            JSON.stringify(result.details === undefined ? { text } : { text, details: result.details }),
          );
          if (member !== 'agents') return detached;
          // Named lookups use agent on the session host and agents on headless hosts.
          const { agents, agent } = detached.details ?? {};
          const rows = agents ?? (agent ? [agent] : undefined);
          if (!Array.isArray(rows)) throw new Error('team.agents returned no structured agent list.');
          if (portable) return rows;
          // Keep legacy fields without making details.agents point back to the result.
          return Object.assign([...rows], detached);
        };
      }
      return members;
    },
  };
}
