import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import {
  PO_INTELLIGENCE_AUTHORITY_CONTRACT,
  PO_INTELLIGENCE_CONTRACT,
  type IntelligenceAuthorityContext,
} from '@agimon-ai/po-core/intelligence';
import {
  PO_SPACE_CONTRACT,
  poSpaceCallerOf,
  type PoSpaceCaller,
  type PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';
import { defineRoot, defineService, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, Path } from 'effect';

import { createSpaceAuditProvider } from '../../../../services/auditResource';
import { createSpaceIntelligenceContributor } from '../../../../services/intelligenceContribution';
import {
  createExplicitSpaceArtifactLinkResolver,
  createSpaceArtifactLinkRegistry,
  SPACE_ARTIFACT_LINKS_CONTRACT,
  SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT,
  type SpaceArtifactLinkDirectory,
  type SpaceArtifactLinkRegistry,
} from '../../../../services/spaceArtifactLinks';
import { createSpaceInspectionProjection } from '../../../../services/spaceInspection';
import { createSpaceNamespace, PO_SPACE_NAMESPACE_SOURCE } from '../../../../services/spaceNamespace';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const SESSION_ROOT_ID = '@agimon-ai/po-space/session';
const SessionRootValue = Context.Service<
  PoRootIdentity<typeof SESSION_ROOT_ID>,
  { readonly directory: SpaceArtifactLinkDirectory; readonly registry: SpaceArtifactLinkRegistry }
>(SESSION_ROOT_ID);
const readLinkDirectory = Effect.map(
  SessionRootValue,
  (root) => root.directory,
) as unknown as Effect.Effect<SpaceArtifactLinkDirectory>;
const readLinkRegistry = Effect.map(
  SessionRootValue,
  (root) => root.registry,
) as unknown as Effect.Effect<SpaceArtifactLinkRegistry>;

/**
 * Registers the session-scoped `po/spaceArtifactLinks` directory and write-only
 * `po/spaceArtifactLinksRegistry`, `space.file` audit resource provider, optional
 * read-only Space intelligence contributor, and optional read-only `space.artifacts`
 * code-mode inspection namespace.
 */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const caller = poSpaceCallerOf(host.context.startedBy);
    let active = true;

    const { parseExplicitSpaceArtifactLink } = yield* WorkspaceEngine;
    const linkRegistry = createSpaceArtifactLinkRegistry(
      {
        isActive: () => active,
      },
      parseExplicitSpaceArtifactLink,
    );

    const getAuthority = (): IntelligenceAuthorityContext | undefined => {
      if (!active) return undefined;
      const authorityService = scope.resolve(PO_INTELLIGENCE_AUTHORITY_CONTRACT);
      if (!authorityService) return undefined;
      return authorityService.resolve();
    };

    const resolveLinks = createExplicitSpaceArtifactLinkResolver(
      {
        directory: () => (active ? scope.resolve(SPACE_ARTIFACT_LINKS_CONTRACT) : undefined),
        isActive: () => active,
      },
      parseExplicitSpaceArtifactLink,
    );

    const resolveSessionTarget = (
      authority: IntelligenceAuthorityContext | undefined,
    ): PoSpaceSessionTarget | undefined => {
      if (!authority) return undefined;
      const isPrivate = authority.lane === 'private';
      const starter: PoSpaceCaller = {
        principal: {
          issuer: authority.principalIssuer,
          subject: authority.principalSubject,
        },
        ...(caller.org !== undefined ? { org: caller.org } : {}),
      };
      return {
        sessionId: authority.sessionId,
        ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
        starter,
        audience: {
          visibility: isPrivate ? 'private' : 'team',
          sharedWithOthers: !isPrivate,
          ...(caller.org !== undefined ? { org: caller.org } : {}),
        },
      };
    };

    const projection = createSpaceInspectionProjection({
      space: () => (active ? scope.resolve(PO_SPACE_CONTRACT) : undefined),
      caller,
      // Zero global scans: only explicitly bound task/objective artifact links are projected.
      resolveLinks,
      resolveSessionTarget,
      isActive: () => active,
    });

    const path = yield* Path.Path;
    const stopAuditResource = scope.follow(PO_AUDIT_RESOURCE_CONTRACT, (registry) =>
      registry.register(
        createSpaceAuditProvider({
          path,
          space: () => scope.resolve(PO_SPACE_CONTRACT),
          caller,
        }),
      ),
    );

    const stopIntelligence = scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
      const registration = intelligence.register(
        createSpaceIntelligenceContributor({
          projection,
          isActive: () => active,
        }),
      );
      return () => registration.dispose();
    });

    const stopNamespace = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const registration = codemode.register(
        PO_SPACE_NAMESPACE_SOURCE,
        createSpaceNamespace({
          projection,
          getAuthority,
          isActive: () => active,
        }),
      );
      return () => registration.dispose();
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        active = false;
        stopNamespace();
        stopIntelligence();
        stopAuditResource();
      }),
    );
    return {
      directory: linkRegistry.directory,
      registry: linkRegistry.registry,
    };
  }),
  {
    id: SESSION_ROOT_ID,
    services: [
      defineService(SPACE_ARTIFACT_LINKS_CONTRACT, readLinkDirectory),
      defineService(SPACE_ARTIFACT_LINKS_REGISTRY_CONTRACT, readLinkRegistry),
    ],
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, WorkspaceEngine],
  },
);
