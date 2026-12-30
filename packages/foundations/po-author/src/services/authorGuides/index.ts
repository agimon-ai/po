import type {
  PoHeadlessHook,
  PoHeadlessHostService,
  PoHeadlessRegistration,
  PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import type { HookMetadata } from '@agimon-ai/po-core/pluginAbi';
import { EMPTY_PACKAGE_RESOURCE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

import { authorLogger } from '../authorLogger';
import type { AuthorService } from '../authorService/type';

const BASE_GUIDE = 'codemode-how-to-author';
const BASE_DESCRIPTION =
  'Open a file as a canvas the person sees, then read and change it through the tools that canvas offers. Use to review or edit a document, image or sheet together with the person from exec.';

export type AuthorGuideHost = Pick<PoHeadlessHostService, 'registerResource' | 'registerHook'>;

/** A guide shipped in this package at `src/prompts/<name>/SKILL.md`. */
function packageGuide(
  name: string,
  description: string | (() => string),
  pinned: boolean,
  resources: PoPackageResource,
): PoHeadlessResource {
  const file = `src/prompts/${name}/SKILL.md`;
  const path = resources.path(import.meta.url, file);
  return {
    name,
    get description() {
      return typeof description === 'string' ? description : description();
    },
    kind: 'skill',
    ...(pinned ? { pinned: true } : {}),
    ...(path === undefined ? {} : { path }),
    read: () => resources.read(import.meta.url, file),
  };
}

/** Synchronous, unlike the guide's own frontmatter; the base guide's description names the guide to load per type. */
const typeDescription = (type: string) =>
  `Review and edit an open ${type} canvas through webmcp: its tools, ordering and refusals. Load before calling its tools.`;

/**
 * Discloses Author guides: the base guide always (unpinned while no canvas is open, so `skills.load`
 * and the `webmcp` namespace guide resolve without prompt cost; pinned while any canvas is open),
 * and one unpinned guide per open type that has one, so type guides stay loadable but out of the prompt.
 *
 * Changes coalesce in a microtask and only the differences are registered or disposed. A change
 * during a turn waits for `agent_end`: a registration while the host prepares the system prompt or
 * dispatches a turn hook fails that turn, so a canvas opened mid-turn is disclosed on the next one.
 */
export function createAuthorGuides(
  agent: AuthorGuideHost,
  service: AuthorService,
  resources: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
  warn: (message: string) => void = (message) => authorLogger.warn(message),
): { dispose(): void } {
  const baseDescription = () => {
    const types = [...new Set(service.openCanvases().map((canvas) => canvas.type))];
    if (types.length === 0) return BASE_DESCRIPTION;
    const named = types.map((type) => {
      const guide = service.guide(type)?.name;
      return guide === undefined ? type : `${type} (load ${guide})`;
    });
    return `${BASE_DESCRIPTION} Open now: ${named.join(', ')}.`;
  };
  const base = packageGuide(BASE_GUIDE, baseDescription, true, resources);
  const idleBase = packageGuide(BASE_GUIDE, BASE_DESCRIPTION, false, resources);
  const builtIn = new Map<string, PoHeadlessResource>();
  const registered = new Map<string, { resource: PoHeadlessResource; registration: PoHeadlessRegistration }>();
  let disposed = false;
  let scheduled = false;
  let inTurn = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const wanted = (): Map<string, PoHeadlessResource> => {
    const next = new Map<string, PoHeadlessResource>();
    const canvases = service.openCanvases();
    if (canvases.length === 0) return next.set(BASE_GUIDE, idleBase);
    next.set(BASE_GUIDE, base);
    for (const { type } of canvases) {
      const guide = service.guide(type);
      if (guide === undefined || next.has(guide.name)) continue;
      let resource = guide.resource ?? builtIn.get(guide.name);
      if (resource === undefined) {
        resource = packageGuide(guide.name, typeDescription(type), false, resources);
        builtIn.set(guide.name, resource);
      }
      next.set(guide.name, resource);
    }
    return next;
  };
  const apply = () => {
    scheduled = false;
    if (disposed || inTurn) return;
    const next = wanted();
    for (const [name, entry] of registered) {
      if (next.get(name) === entry.resource) continue;
      registered.delete(name);
      entry.registration.dispose();
    }
    for (const [name, resource] of next) {
      if (registered.has(name)) continue;
      try {
        registered.set(name, { resource, registration: agent.registerResource(resource) });
      } catch (error) {
        // This runs in a microtask, so a throw would take down the server. A host that refuses a
        // guide is closing, typically while plugins drop their canvas types on teardown: stop for good.
        warn(`Author stopped disclosing canvas guides: ${error instanceof Error ? error.message : String(error)}`);
        stop();
        return;
      }
    }
  };
  const schedule = () => {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(apply);
  };
  const startTurn = () => {
    inTurn = true;
  };
  const endTurn = () => {
    inTurn = false;
    // After the hook dispatch returns: a registration inside it blocks the hooks that follow.
    if (flushTimer !== undefined || disposed) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      schedule();
    }, 0);
  };

  const hooks = [
    agent.registerHook({
      name: 'author-freeze-guides-on-run-start',
      description: 'Defer canvas guide registration changes while an agent run is active.',
      event: 'agent_start',
      handle: startTurn,
    } satisfies PoHeadlessHook<'agent_start'> & HookMetadata),
    agent.registerHook({
      name: 'author-freeze-guides-before-prompt',
      description: 'Defer canvas guide registration changes while the agent prompt is being prepared.',
      event: 'before_agent_start',
      stage: 'prepare',
      handle: startTurn,
    } satisfies PoHeadlessHook<'before_agent_start'> & HookMetadata),
    agent.registerHook({
      name: 'author-flush-guides-after-run',
      description: 'Schedule deferred canvas guide registration changes after the agent run ends.',
      event: 'agent_end',
      stage: 'finalize',
      handle: endTurn,
    } satisfies PoHeadlessHook<'agent_end'> & HookMetadata),
  ];
  const unsubscribe = service.subscribe(schedule);
  schedule();

  function stop(): void {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    for (const entry of registered.values()) entry.registration.dispose();
    registered.clear();
    for (const hook of hooks) hook.dispose();
  }

  return { dispose: stop };
}
