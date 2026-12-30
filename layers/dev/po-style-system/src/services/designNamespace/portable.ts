import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { DESIGN_CAPABILITIES_CONTRACT, unavailable } from '../designCapabilities';
import { createDesignOperations } from '../designOperations/index.edge';
import type { PortableDesignOperations } from '../designOperations/type';
import { DESIGN_ACCESS } from './access';
import { REPORT_DECLARATIONS } from './reportDeclarations';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export function portableDesignNamespace(sessionId: string, operations: PortableDesignOperations): PoCodemodeNamespace {
  return {
    name: 'design',
    portable: true,
    access: DESIGN_ACCESS,
    guide: 'codemode-how-to-style-system',
    summary:
      'Discover a static design target, read story metadata and check or verify source. Rendered fidelity is BLOCKED; retain mockup.',
    declarations: `declare namespace Design {
${REPORT_DECLARATIONS}
}
declare const design: {
  /** Static operations available on this host. */
  capabilities(): Promise<{ operations: ('discover' | 'metadata' | 'check' | 'verify')[]; fidelity: 'BLOCKED' }>;
  /** Read the component, story export and declared tokens. */
  discover(input: { targetPath: string }): Promise<{ component: Design.MetadataResult; storyExport: string; tokens: string[] }>;
  /** Read story exports without executing source. */
  metadata(input: { storyPath: string; appPath?: string }): Promise<Design.MetadataResult>;
  /** Run static checks without writing a report. */
  check(input: { targetPath: string }): Promise<Design.CheckReport>;
  /** Compare a saved report to current source. */
  verify(input: { reportPath: string }): Promise<Design.VerificationResult>;
};`,
    bind(run) {
      if (run.sessionId !== sessionId) throw new Error('Design namespace belongs to another session.');
      const disposal = new AbortController();
      run.onDispose(() => disposal.abort());
      const signal = AbortSignal.any([run.signal, disposal.signal]);
      const bind =
        <Input, Result>(operation: (input: Input, signal: AbortSignal) => Promise<Result>) =>
        async (input: Input) => {
          signal.throwIfAborted();
          const result = await operation(input, signal);
          signal.throwIfAborted();
          return structuredClone(result);
        };
      const members: Record<string, unknown> = {
        capabilities: bind(async () => operations.capabilities),
        metadata: bind(operations.metadata.bind(operations)),
        check: bind(operations.check.bind(operations)),
        verify: bind(operations.verify.bind(operations)),
        discover: bind(operations.discover.bind(operations)),
      };
      for (const name of [
        'review',
        'reviewStatus',
        ...(!run.child
          ? ['reviewPending', 'reviewDisposition', 'requestTargetApproval', 'applyStyleRuleProposal']
          : []),
        'componentVisual',
        'preview',
        'render',
        'build',
        'cssClasses',
        'themes',
        'sharedComponents',
        'appComponents',
      ])
        members[name] = async () => unavailable(name);
      if (!run.child) members.restart = async () => unavailable('restart');
      return members;
    },
  };
}

/** Session binding for a portable host. No renderer, browser resources, or preview APIs. */
export const mountPortableDesign = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const { context } = yield* PO_SERVER_HOST_CONTRACT;
  const { sessionId, cwd, workspaceRoot } = context;
  if (context.scope !== 'session' || !sessionId || !cwd || !workspaceRoot) return;
  const fs = yield* PO_FS_CONTRACT;
  const agent = yield* PoHeadlessHost;
  const canonical = (input: string) =>
    Effect.promise(async () => getOrThrow(await fs.canonicalPath(input, BACKGROUND_CONTEXT)));
  const path = yield* Path.Path;
  const operations = createDesignOperations({
    fs,
    path,
    invocation: yield* PoInvocation,
    cwd: yield* canonical(cwd),
    workspaceRoot: yield* canonical(workspaceRoot),
  });
  const withdraw = yield* Effect.promise(() => scope.provide(DESIGN_CAPABILITIES_CONTRACT, operations.capabilities));
  yield* Effect.addFinalizer(() => Effect.promise(withdraw));
  const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    const namespace = portableDesignNamespace(sessionId, operations);
    const binding = new AbortController();
    const registration = codemode.register('@agimon-ai/po-style-system', {
      ...namespace,
      bind(run) {
        agent?.assertActive('@agimon-ai/po-style-system');
        binding.signal.throwIfAborted();
        return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, binding.signal]) });
      },
    });
    return () => {
      binding.abort();
      registration.dispose();
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stop));
});
