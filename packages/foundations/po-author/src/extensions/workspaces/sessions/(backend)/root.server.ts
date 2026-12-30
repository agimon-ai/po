import { ARTIFACTS_CONTRACT, type ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_SPACE_CONTRACT, PO_SPACE_SESSIONS_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_TRAIL_CONTRACT,
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Layer, Option, Path } from 'effect';

import { createAuthorCatalog } from '../../../../services/authorCatalog';
import { authorFeedbackLedgerHooks, createAuthorFeedbackLedger } from '../../../../services/authorFeedbackLedger';
import type { AuthorFeedbackLedger } from '../../../../services/authorFeedbackLedger/type';
import { createAuthorGuides } from '../../../../services/authorGuides';
import { createAuthorService } from '../../../../services/authorService';
import { PO_AUTHOR_CONTRACT, type AuthorService } from '../../../../services/authorService/type';
import { AUTHOR_DIRECT_TOOL_NAMES } from '../../../../services/authorTools';
import { createWebmcpNamespace } from '../../../../services/webmcpNamespace';
import { authorCanvasesFrame } from '../../../../types/webAuthor';
import { AuthorServerRuntime, type AuthorServerScope } from './_lib/serverRuntime';
import { createAuthorPackageApi, createAuthorSessionApi } from './api/author/_lib/authorApi';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const buildRuntime = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const invocation = yield* PoInvocation;
  // Author also serves sessions without an agent (the document API alone), so the headless host is optional and
  // read without an inject, which would hold the root until an agent binds. This is the package's owner view, so
  // the guides it registers carry this package's identity.
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const { environment, directEvents } = host.context;
  if (agent && environment === undefined) throw new Error('Author requires an admitted session environment.');
  const homeDirectory = host.context.homeDirectory ?? agent?.context.configHomeDirectory;
  const artifactEnvironment =
    environment === undefined
      ? homeDirectory
        ? Object.freeze({ HOME: homeDirectory })
        : undefined
      : environment.HOME || !homeDirectory
        ? environment
        : Object.freeze({ ...environment, HOME: homeDirectory });
  let disposed = false;
  // Read at use time: artifact storage is optional and may rebind while the session runs.
  const workflowVisible: ArtifactWorkflowVisibility = (relativePath, kind) =>
    !disposed && scope.resolve(ARTIFACTS_CONTRACT)?.workflowVisible(relativePath, kind) === true;
  const cwd = agent?.context.cwd ?? host.context.cwd;
  const sessionId = agent?.context.sessionId ?? host.context.sessionId;
  // Assigned below, once the catalog exists; the registry's first publish is the empty list it already starts with.
  let service: AuthorService | undefined;
  // Assigned below when an agent is bound; the annotations route reads it at request time.
  let ledger: AuthorFeedbackLedger | undefined;
  const fileSystem = scope.resolve(PO_FS_CONTRACT);
  // Local-disk saves keep their descriptor checks; hosts without one save through `fileSystem`.
  const path = yield* Path.Path;
  const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
  const space = scope.resolve(PO_SPACE_CONTRACT);
  const sessions = scope.resolve(PO_SPACE_SESSIONS_CONTRACT);
  const startedBy = host.context.startedBy;
  const session =
    (cwd || space) && sessionId && artifactEnvironment
      ? createAuthorSessionApi(
          cwd,
          sessionId,
          artifactEnvironment,
          (canvases) => service?.changed(canvases),
          workflowVisible,
          fileSystem,
          {
            space,
            sessions,
            startedBy,
            path,
            guardedFiles,
            isDisposed: () => disposed,
            readAnnotations: () => ledger?.snapshot() ?? [],
            invocation,
            auditTrail: () => scope.resolve(PO_AUDIT_TRAIL_CONTRACT),
          },
        )
      : undefined;
  const warn = (message: string): void => {
    void invocation.runExit(Effect.logWarning(message));
  };
  const catalog = createAuthorCatalog(session?.catalog);
  // Previews admit and read files exactly as the session's document routes do.
  const authorService = createAuthorService(
    catalog,
    session !== undefined && cwd && sessionId && artifactEnvironment
      ? {
          warn,
          preview: {
            path,
            ...(guardedFiles ? { guardedFiles } : {}),
            cwd,
            sessionId,
            environment: artifactEnvironment,
            workflowVisible,
            ...(fileSystem ? { fileSystem } : {}),
          },
        }
      : { warn },
  );
  service = authorService;
  if (session !== undefined && sessionId !== undefined) {
    // Types follow plugin registrations too, so every change republishes the typed list.
    const publish = () =>
      directEvents?.publish(authorCanvasesFrame, sessionId, { canvases: [...authorService.openCanvases()] });
    const unsubscribe = authorService.subscribe(() => {
      // Followers can withdraw types after shutdown or a successor has taken over.
      if (scope.resolve(PO_AUTHOR_CONTRACT) === authorService) publish();
    });
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    publish();
  }
  const assertAlive = () => {
    if (disposed) throw new Error('Author session is disposed.');
  };
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      disposed = true;
    }),
  );
  if (agent) {
    // Annotations the person sends are tracked until the agent resolves each one; settling with any open warns.
    ledger = createAuthorFeedbackLedger();
    const ledgerHooks = authorFeedbackLedgerHooks(ledger).map((hook) => agent.registerHook(hook));
    yield* Effect.addFinalizer(() => Effect.sync(() => ledgerHooks.forEach((hook) => hook.dispose())));
    const feedback = ledger;
    // webmcp covers every direct tool, so code mode withdraws them; the guides teach webmcp, so they follow it.
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const lifetime = new AbortController();
      const namespace = createWebmcpNamespace(
        authorService,
        agent.context.sessionId,
        () => {
          lifetime.signal.throwIfAborted();
          assertAlive();
          agent.assertActive('@agimon-ai/po-author');
        },
        feedback,
      );
      const registration = codemode.register('@agimon-ai/po-author', namespace);
      const withdrawn = agent.registerToolRestriction({ excludedTools: [...AUTHOR_DIRECT_TOOL_NAMES] });
      const guides = createAuthorGuides(agent, authorService, scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT), warn);
      return () => {
        lifetime.abort();
        guides.dispose();
        withdrawn.dispose();
        registration.dispose();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopCodemode));
  }
  return {
    api: session?.api ?? createAuthorPackageApi(path, guardedFiles, fileSystem, invocation),
    catalog: authorService,
    assertAlive,
    service: authorService,
  } satisfies AuthorServerScope;
});

/** The runtime and the po/author contract it publishes, built together so both share one service. */
const runtimeLayer = Layer.effect(AuthorServerRuntime, buildRuntime);
const authorLayer = defineService(
  PO_AUTHOR_CONTRACT,
  Effect.map(AuthorServerRuntime, (runtime) => runtime.service),
);

const services = [Layer.provideMerge(authorLayer, runtimeLayer)] as const;

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-author/session',
  exclusive: false,
  services,
});
