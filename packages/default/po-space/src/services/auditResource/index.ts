import { poSessionStarterFrom } from '@agimon-ai/po-core/packageApi';
import {
  PO_PERSONAL_SPACE,
  poSpaceCallerOf,
  type PoSpaceCaller,
  type PoSpaceService,
} from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type {
  AuditStore,
  CommittedAuditMutation,
  PoHumanIdentityService,
  AuditActorRef,
  AuditResourceInput,
  AuditResourceProvider,
  AuditResourceRef,
} from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, References, type Path } from 'effect';

import { matchSpaceFile, sha256Hex, type StreamingSpaceService, validateRelativePath } from '../space';

export interface SpaceAuditProviderOptions {
  readonly path: Path.Path;
  readonly space: () => StreamingSpaceService | undefined;
  readonly caller: PoSpaceCaller;
}

const SPACE_FILE_KIND = 'space.file';
const SPACE_PREFIXES = ['@space:', 'space:'] as const;

function safeRelativePath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return validateRelativePath(raw);
  } catch {
    return undefined;
  }
}

function parseSpacePrefix(raw: string): { spaceId: string; path: string } | undefined {
  for (const prefix of SPACE_PREFIXES) {
    if (!raw.startsWith(prefix)) continue;
    const rest = raw.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0 || slash === rest.length - 1) return undefined;
    const spaceId = rest.slice(0, slash);
    const rel = safeRelativePath(rest.slice(slash + 1));
    if (!spaceId || !rel || spaceId.includes('\\') || spaceId.includes('\0') || spaceId === '..' || spaceId === '.') {
      return undefined;
    }
    return { spaceId, path: rel };
  }
  return undefined;
}

// Compatibility for hosts supplying only the public Space contract.
async function findSpaceFile(path: Path.Path, service: StreamingSpaceService, caller: PoSpaceCaller, raw: string) {
  const signal = new AbortController().signal;
  if (service.findSpaceFile) return service.findSpaceFile(caller, raw, signal);
  for (const space of (await service.spaces?.(caller, signal)) ?? []) {
    const location = await service.resolve(caller, space.id, signal);
    const match = location && matchSpaceFile(path, space.id, location.root, raw);
    if (match) return match;
  }
  return undefined;
}

/**
 * Creates the canonical audit resource provider for Space entries (`space.file`).
 * Uses live `space.resolve()` for read checks and fails closed when unavailable or denied.
 */
export function createSpaceAuditProvider(options: SpaceAuditProviderOptions): AuditResourceProvider {
  async function resolveScope(spaceId: string) {
    if (
      !spaceId ||
      spaceId.includes('/') ||
      spaceId.includes('\\') ||
      spaceId.includes('\0') ||
      spaceId === '.' ||
      spaceId === '..'
    )
      return undefined;
    try {
      const location = await options.space()?.resolve(options.caller, spaceId, new AbortController().signal);
      if (!location?.root) return undefined;
      const hash = await sha256Hex(new TextEncoder().encode(location.root));
      return spaceId + ':' + hash;
    } catch {
      return undefined;
    }
  }
  return {
    kind: SPACE_FILE_KIND,
    async canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined> {
      const service = options.space();
      if (!service) return undefined;
      const raw = input.path;
      if (input.kind === 'file' && raw && options.path.isAbsolute(raw)) {
        const match = await findSpaceFile(options.path, service, options.caller, raw);
        if (!match) return undefined;
        return {
          kind: match.spaceId === PO_PERSONAL_SPACE ? 'host.artifact' : SPACE_FILE_KIND,
          scope: match.spaceId + ':' + (await sha256Hex(new TextEncoder().encode(match.root))),
          id: match.id,
        };
      }
      const parsed = input.kind === 'file' && input.path ? parseSpacePrefix(input.path) : undefined;
      if (!parsed && input.kind !== SPACE_FILE_KIND) return undefined;
      const spaceId = parsed?.spaceId ?? input.space ?? input.scope ?? PO_PERSONAL_SPACE;
      const id = parsed?.path ?? safeRelativePath(input.id ?? input.path);
      if (!id) return undefined;
      const scope = await resolveScope(spaceId);
      return scope ? { kind: spaceId === PO_PERSONAL_SPACE ? 'host.artifact' : SPACE_FILE_KIND, scope, id } : undefined;
    },
    async canRead(ref: AuditResourceRef): Promise<boolean> {
      if (
        ref.kind !== (ref.scope.startsWith(PO_PERSONAL_SPACE + ':') ? 'host.artifact' : SPACE_FILE_KIND) ||
        !ref.scope ||
        !safeRelativePath(ref.id)
      )
        return false;
      const separator = ref.scope.lastIndexOf(':');
      return separator > 0 && (await resolveScope(ref.scope.slice(0, separator))) === ref.scope;
    },
  };
}

export function createSpaceAuditSink(
  path: Path.Path,
  space: PoSpaceService,
  store: () => AuditStore | undefined,
  identities: () => PoHumanIdentityService | undefined,
  invocation: PoInvocation['Service'] = {
    runExit: Effect.runPromiseExitWith(Context.make(References.MinimumLogLevel, 'Info')),
  },
) {
  async function actorFor(caller: CommittedAuditMutation['caller']): Promise<AuditActorRef> {
    if (caller?.principal) {
      try {
        const { issuer, subject } = caller.principal;
        const human = await identities()?.resolve({
          kind: 'member',
          issuer,
          subject,
          org: caller.org,
          orgIncarnation: caller.orgIncarnation,
        });
        if (human?.profileId) return { kind: 'human', profileId: human.profileId };
      } catch {
        // Never infer a human from an unverified device or failed lookup.
      }
    }
    return { kind: 'unknown' };
  }
  return {
    async recordCommitted(input: CommittedAuditMutation) {
      const target = store();
      if (!target) return;
      const occurredAt = Date.now();
      const caller = poSpaceCallerOf(poSessionStarterFrom(input.caller ?? undefined));
      const provider = createSpaceAuditProvider({ path, space: () => space, caller });
      const resource = await provider.canonicalize(input.resource);
      if (!resource) return;
      const previousResource = input.previousResource && (await provider.canonicalize(input.previousResource));
      const entryId = crypto.randomUUID();
      const mutation = {
        entryId,
        occurredAt,
        resource,
        previousResource,
        partition: resource.kind + ':' + resource.scope,
        mutationKey: input.mutationKey ?? entryId,
        actor: await actorFor(input.caller),
        action: input.action,
        producer: input.producer,
        revisionRef: input.revisionRef,
      };
      const append = Effect.tryPromise(() => target.append(mutation));
      await invocation.runExit(
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 3; attempt++) {
            const ok = yield* append.pipe(
              Effect.as(true),
              Effect.catch(() => Effect.succeed(false)),
            );
            if (ok || attempt === 2) return;
            yield* Effect.sleep(20 * (attempt + 1));
          }
        }),
      );
    },
  };
}
