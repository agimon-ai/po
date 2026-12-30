import { ARTIFACTS_CONTRACT, type ArtifactWorkflowVisibility } from '@agimon-ai/po-artifact';
import { artifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_CONFINED_WRITE_CONTRACT,
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path, Effect } from 'effect';

import { SCAFFOLD_SOURCE } from '../../../../constants/scaffold';
import { publishScaffoldLatentOffers } from '../../../../services/latentOffers';
import { scaffoldLibraryFor } from '../../../../services/scaffoldMount';
import { createScaffoldAuthorNamespace, createScaffoldNamespace } from '../../../../services/scaffoldNamespace';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const HELP_MODE = PO_HELP_WHEN.state['mode'];
const helpActive = (selection: PoHeadlessSelection): boolean => selection.state?.['mode']?.includes(HELP_MODE) === true;

/** Registers the scaffold namespace while po-codemode and po-fs are bound, and scaffoldAuthor while Help mode is on. */
export default defineRoot(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const agent = yield* PoHeadlessHost;
    const { sessionId, startedBy, environment, homeDirectory } = host.context;
    // The repository root on Node; the edge admits only the session's working directory.
    const workspaceRoot = host.context.workspaceRoot ?? host.context.cwd;
    // Without a checkout the namespace still writes artifacts; workspace targets refuse.
    if (host.scope !== 'session' || !sessionId) return undefined;
    const artifacts = environment ? artifactRoot(path, sessionId, environment, homeDirectory) : undefined;
    const closed = new AbortController();
    yield* Effect.addFinalizer(() => Effect.sync(() => closed.abort()));
    // Read at use time: po-artifact may be selected or removed while the session runs.
    const workflowVisible: ArtifactWorkflowVisibility = (relativePath, kind) =>
      !closed.signal.aborted && scope.resolve(ARTIFACTS_CONTRACT)?.workflowVisible(relativePath, kind) === true;
    const stop = scope.follow(PO_FS_CONTRACT, (fs) =>
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const confinedWrite = scope.resolve(PO_CONFINED_WRITE_CONTRACT);
        // Hosted levels follow who started the session, as the host recorded it; never what the agent says.
        const { library, host: hostKind } = scaffoldLibraryFor({ path, host, scope, invocation }, fs, {
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(startedBy ? { person: startedBy } : {}),
        });
        const lifetime = new AbortController();
        const owned = AbortSignal.any([closed.signal, lifetime.signal]);
        const registration = codemode.register(
          SCAFFOLD_SOURCE,
          createScaffoldNamespace({
            path,
            sessionId,
            signal: owned,
            library,
            ...(workspaceRoot ? { workspaceRoot } : {}),
            ...(artifacts ? { artifactRoot: artifacts } : {}),
            workflowVisible,
            fs,
            ...(confinedWrite ? { confinedWrite } : {}),
            assertAvailable: () => agent.assertActive(SCAFFOLD_SOURCE),
          }),
        );
        // Authoring changes what every later session can write, so the registry turns it on only while Help mode matches.
        const author = codemode.register(SCAFFOLD_SOURCE, {
          ...createScaffoldAuthorNamespace({
            scope,
            sessionId,
            signal: owned,
            library,
            host: hostKind,
            assertAvailable: () => {
              agent.assertActive(SCAFFOLD_SOURCE);
              if (!helpActive(agent.context.selection)) throw new Error('scaffoldAuthor needs Help mode.');
            },
          }),
          when: PO_HELP_WHEN,
          access: {
            caller: 'main',
            effect: 'write',
            members: { list: { effect: 'read' }, scopes: { effect: 'read' }, read: { effect: 'read' } },
          },
        });
        const stopLatent = publishScaffoldLatentOffers(scope, library, () => agent.context.selection, owned);
        return () => {
          stopLatent();
          lifetime.abort();
          author.dispose();
          registration.dispose();
        };
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return undefined;
  }),
  {
    id: '@agimon-ai/po-scaffold/session',
    exclusive: false,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PoHeadlessHost],
  },
);
