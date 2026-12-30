import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import {
  BACKGROUND_CONTEXT,
  FileError,
  getOrThrow,
  withAbortSignal,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { PO_ISOLATE_CONTRACT, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { DeferredSkillSnapshot } from '../../types/skills';
import {
  createSessionLoadSkillTool,
  createSessionSearchSkillsTool,
  rankSkills,
  missingSkillMessage,
  searchesPinned,
} from '../mcpSkillTools';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export const SKILL_NAMESPACE_SOURCE = '@agimon-ai/po-skill';
/** The code-mode namespace that replaces both discovery tools where live objects are bound. */
export const SKILLS_NAMESPACE = 'skills';

interface SkillMatch {
  name: string;
  description: string;
  active: boolean;
}

function queryOf(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  const query = typeof input === 'object' && input !== null ? (input as { query?: unknown }).query : 0;
  if (query === undefined || typeof query === 'string') return query;
  throw new Error('Pass { query?: string }.');
}

/** Help guides stay withdrawn while Help mode is off; name the mode so the agent can ask for it instead. */
function inactiveModeOf(name: string, host: Pick<PoHeadlessHostService, 'context'>): string | undefined {
  const mode = PO_HELP_WHEN.state.mode;
  if (!name.startsWith(`${mode}-how-to-`)) return undefined;
  return host.context.selection?.state?.['mode']?.includes(mode) ? undefined : mode;
}

function nameOf(input: unknown): string {
  const name = (input as { name?: unknown } | null)?.name;
  if (typeof name !== 'string' || name.trim() === '')
    throw new Error('Pass { name: string }, a name from skills.search.');
  return name;
}

/**
 * Skills of every domain in domains.yaml, selected or not, plus the session's own. Reading one never selects its
 * domain or plugin, so it grants no tools, hooks or MCP servers. Disabled plugins never reach the inventory.
 */
export function createSkillNamespace(
  host: Pick<PoHeadlessHostService, 'listSkills' | 'readSkill' | 'context'>,
  inventory: DeferredSkillSnapshot,
  fs: FileSystem,
): PoCodemodeNamespace {
  return {
    name: SKILLS_NAMESPACE,
    skillLoader: true,
    skillNames: () => {
      const names = new Set<string>();
      for (const entry of host.listSkills({ includePinned: true })) names.add(entry.name);
      for (const entry of inventory.skills) names.add(entry.name);
      return [...names];
    },
    // Namespace stays main-only (default caller); read members opt in to fork-readonly only.
    portable: true,
    access: {
      childScope: 'session-only',
      effect: 'read',
      members: {
        search: { effect: 'read', forkReadonly: true as const },
        load: { effect: 'read', forkReadonly: true as const },
      },
    },
    summary: 'Search and read skills beyond the active set, including unselected domains. Reading enables nothing.',
    declarations: `declare const skills: {
  /** Active skills first, then skills of unselected domains. Omit query to list everything. */
  search(input?: { query?: string }): Promise<{ name: string; description: string; active: boolean }[]>;
  /** Full SKILL.md text by exact name from search. Grants no tools, hooks or MCP servers. */
  load(input: { name: string }): Promise<string>;
};`,
    bind(run) {
      if (run.sessionId !== host.context.sessionId) throw new Error('Skills namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        if (disposed) throw new Error('Skills namespace run is disposed.');
        run.signal.throwIfAborted();
      };
      return {
        async search(input?: unknown): Promise<SkillMatch[]> {
          const query = queryOf(input);
          check();
          const seen = new Set<string>();
          const all: SkillMatch[] = [];
          for (const { name, description } of host.listSkills({ includePinned: searchesPinned(query) })) {
            seen.add(name);
            all.push({ name, description, active: true });
          }
          for (const { name, description } of inventory.skills)
            if (!seen.has(name)) all.push({ name, description, active: false });
          return rankSkills(all, query);
        },
        async load(input: unknown): Promise<string> {
          const name = nameOf(input);
          try {
            check();
            const active = host.readSkill(name);
            if (active !== undefined) return active;
            // Exact inventory names only, so a script can never steer the read to another path.
            const skill = inventory.skills.find((entry) => entry.name === name);
            if (!skill) {
              const mode = inactiveModeOf(name, host);
              if (mode !== undefined)
                throw new Error(
                  `Skill '${name}' requires mode '${mode}' (inactive). Call modes.enable({ id: '${mode}', reason }) to request approval.`,
                );
              const message = missingSkillMessage(host, name) + ' Use skills.search to find one.';
              run.note?.(message);
              throw new Error(message);
            }
            const text = getOrThrow(
              await fs.readTextFile(skill.filePath, withAbortSignal(run.signal, BACKGROUND_CONTEXT)),
            );
            check();
            return text;
          } catch (error) {
            if (error instanceof FileError && error.code === 'not_found') run.note?.(missingSkillMessage(host, name));
            if (error instanceof FileError && error.code === 'permission_denied') run.note?.('Skill access denied.');
            throw error;
          }
        },
      };
    },
  };
}

export function mountSkillNamespace(
  host: Pick<PoHeadlessHostService, 'listSkills' | 'readSkill' | 'context' | 'registerTool'>,
  inventory: DeferredSkillSnapshot,
  fs: FileSystem,
) {
  return (scope: Pick<PoServerScopeService, 'follow'>): (() => void) => {
    // The direct tools stay only where exec cannot bind this non-portable namespace, which covers both.
    // Registered here rather than restricted, so the remote MCP load_skill and search_skills stay.
    const tools = [
      host.registerTool(createSessionLoadSkillTool(host)),
      host.registerTool(createSessionSearchSkillsTool(host)),
    ];
    const withdraw = () => {
      for (const tool of tools.splice(0)) tool.dispose();
    };
    // The namespace mounts while both code mode and an isolate are bound.
    const stop = scope.follow(PO_ISOLATE_CONTRACT, (isolate) =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const registration = codemode.register(SKILL_NAMESPACE_SOURCE, createSkillNamespace(host, inventory, fs));
        // ponytail: the tools do not come back if code mode leaves mid-session; the next session has them.
        if (isolate.liveObjects === true) withdraw();
        return () => registration.dispose();
      }),
    );
    return () => {
      stop();
      withdraw();
    };
  };
}
