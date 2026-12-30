import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoHeadlessCommand, PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import {
  EMPTY_PACKAGE_RESOURCE,
  type PoPackageResource,
  type PoWorkerThreadsService,
} from '@agimon-ai/po-core/serverPlugin';
import type { DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { Effect, Path } from 'effect';

import { SKILL_INVENTORY_FRESH_MS } from '../../../../../constants/skillInventory';
import { discoverServerSkills, type ServerSkillGroup } from '../../../../../services/serverInventory';
import { groupConditions } from '../../../../../services/serverInventory/grouping';
import { inventoryDiscovery } from '../../../../../services/serverInventory/shared';
import type { SkillInventory } from '../../../../../types/skillInventoryContract';
import type { DeferredSkillSnapshot } from '../../../../../types/skills';
import { createSkillCommands } from './skillCommands';

export interface SkillServer {
  readonly commands: readonly PoHeadlessCommand[];
  readonly resources: readonly PoHeadlessResource[];
  readonly inventory: DeferredSkillSnapshot;
  readonly mcpGroups: readonly ServerSkillGroup[];
}

export const createSkillServer = Effect.fnUntraced(function* (
  agent: PoHeadlessHostService,
  fs: FileSystem,
  path: Path.Path,
  t?: (key: string, fallback: string) => string,
  resources: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
  discovery?: DomainDiscovery,
  refresh = false,
  signal?: AbortSignal,
  readOrigin?: () => Promise<string | null>,
  workerThreads?: PoWorkerThreadsService,
  hostHomeDirectory?: string,
  workspace?: SkillInventory,
  onCoalesced?: () => void,
) {
  const execution = agent.context;
  // Sessions with the same inputs share one discovery. The key holds every input discoverServerSkills
  // reads besides the disk, so equal keys give equal inventories, and the window bounds how old that
  // read of the disk can be.
  const window = Math.floor(Date.now() / SKILL_INVENTORY_FRESH_MS);
  const key = [
    'inventory',
    execution.repoRoot,
    execution.cwd,
    execution.configHomeDirectory ?? execution.environment.HOME ?? hostHomeDirectory,
    execution.environment.PO_HOME,
    ...(readHarnessState(execution.environment, undefined, path).skillDirectories ?? []),
    window,
  ];
  // A mounted domain service owns its revision. Never borrow a stale window across an explicit refresh.
  const repositoryOnly =
    discovery?.manifest && Object.keys(discovery.domains).length === 0 && !discovery.manifest.standalone?.length;
  const { inventory, catalog, groups, mcpGroups, relations } = yield* workspace &&
  discovery?.manifest &&
  !discovery.manifest.standalone?.length
    ? workspace.read(execution, discovery, refresh, onCoalesced)
    : inventoryDiscovery(
        fs,
        key,
        window,
        !!repositoryOnly,
        refresh,
        signal,
        (scanSignal, sharedWorkerThreads) =>
          discoverServerSkills(
            execution,
            fs,
            scanSignal,
            discovery,
            readOrigin,
            sharedWorkerThreads,
            hostHomeDirectory,
          ).pipe(Effect.provideService(Path.Path, path)),
        workerThreads,
      );
  return {
    commands: createSkillCommands(inventory, catalog, groups, fs, t),
    inventory,
    mcpGroups,
    resources: [
      // Each skill joins the prompt's one <available_skills> list, gated like the rest.
      ...groups.flatMap((group) =>
        groupConditions(group).flatMap((when) =>
          group.skills.map((skill) => ({
            name: skill.name,
            description: skill.description,
            path: skill.filePath,
            kind: 'skill' as const,
            ...(relations?.[skill.filePath] === undefined ? {} : { relations: relations[skill.filePath] }),
            ...(when === undefined ? {} : { when }),
            read: async () => getOrThrow(await fs.readTextFile(skill.filePath, BACKGROUND_CONTEXT)),
          })),
        ),
      ),
      ...[
        {
          name: 'help-how-to-author-skill',
          description:
            'Author and distribute Po agent skills. Use when creating a SKILL.md, contributing a runtime skill directory, or publishing activation-gated Help prompts and diagnostic tools.',
        },
        {
          name: 'help-how-to-skill',
          description:
            "Use Po's skill catalog and deferred discovery. Diagnose missing or shadowed skills and invoke the narrowest available guidance.",
        },
      ].map((skill) => ({
        ...skill,
        when: PO_HELP_WHEN,
        kind: 'skill' as const,
        path: resources.path(import.meta.url, `src/prompts/${skill.name}/SKILL.md`),
        read: () => resources.read(import.meta.url, `src/prompts/${skill.name}/SKILL.md`),
      })),
    ],
  } satisfies SkillServer;
});
