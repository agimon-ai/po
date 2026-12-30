import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService, PoHeadlessToolRestriction } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { PO_PERSONAL_SPACE, PO_SPACE_CONTRACT, type PoSpaceService } from '@agimon-ai/po-core/platform';
import { defineTool, type PoPluginToolResult, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';

import { ArtifactMoveInputSchema } from '../../schemas/artifactTools';
import { validateArtifactRead } from '../artifactFiles/artifactPaths';
import { moveArtifactToSpace } from '../artifactsApi';
import type { ArtifactNamespaceOptions } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export const ARTIFACT_MOVE_TOOL = 'artifacts_move_to_space';

function moveInput(input: unknown, options: ArtifactNamespaceOptions) {
  if (!Check(ArtifactMoveInputSchema, input))
    throw new Error('Provide only the session-relative artifact path and, optionally, a space id.');
  validateArtifactRead(input.path, options.storage.workflowVisible);
  return { path: input.path, space: input.space ?? PO_PERSONAL_SPACE };
}

function createArtifactMoveApproval(
  options: ArtifactNamespaceOptions,
  space: () => PoSpaceService | undefined,
): PoApprovalPolicy {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  return {
    requirement: 'human',
    resolve: ([input]) => [moveInput(input, options)],
    async describe(input) {
      const value = moveInput(input, options);
      const destination = (await space()?.spaces(options.caller, new AbortController().signal))?.find(
        (info) => info.id === value.space,
      );
      if (!destination) throw new Error('This space is unavailable.');
      const content = [value.path, destination.label].filter((text) => text.length > 300).join('\n');
      if (content.length > 65_536) throw new Error('File move description is too long to approve.');
      return {
        source: t('artifact.approval.source', 'Files'),
        title: t('artifact.approval.moveTitle', 'Move a file to a space'),
        summary: t(
          'artifact.approval.moveSummary',
          'Move this session file to the destination space without overwriting an existing file. The session copy is removed when the move completes, so older session links stop working.',
        ),
        details: [
          {
            label: t('artifact.approval.file', 'File'),
            value: value.path.length > 300 ? t('artifact.approval.fullPath', 'Full path below') : value.path,
          },
          {
            label: t('artifact.approval.destination', 'Destination'),
            value:
              destination.label.length > 300
                ? t('artifact.approval.fullSpace', 'Full space name below')
                : destination.label,
          },
          {
            label: t('artifact.approval.access', 'Who can use it'),
            value:
              value.space === PO_PERSONAL_SPACE
                ? t(
                    'artifact.approval.personalAccess',
                    "Sessions acting for the same person. The host owner's Personal is also used by local callers without a signed-in identity.",
                  )
                : t(
                    'artifact.approval.providerAccess',
                    "People and sessions allowed by this space's provider, which checks access on every call.",
                  ),
          },
        ],
        ...(content ? { content } : {}),
        artifacts: [{ path: value.path, label: t('artifact.approval.moveFile', 'File to move') }],
      };
    },
  };
}

const detached = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const result = (details: unknown): PoPluginToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
  details,
});

/** Both surfaces use this boundary; po-space does the safe move. */
async function move(
  options: ArtifactNamespaceOptions,
  space: PoSpaceService | undefined,
  input: unknown,
  signal: AbortSignal = new AbortController().signal,
) {
  signal.throwIfAborted();
  options.assertAvailable();
  const resolved = moveInput(input, options);
  const value = await moveArtifactToSpace(
    options.root,
    options.storage,
    space,
    resolved.path,
    signal,
    resolved.space,
    options.caller,
    {
      trail: options.auditTrail,
      sessionId: options.sessionId,
    },
  );
  // The files have moved; a run cancelled meanwhile still gets the receipt rather than a false failure.
  return detached(value);
}

export function createArtifactNamespace(
  options: ArtifactNamespaceOptions,
  space: () => PoSpaceService | undefined = () => undefined,
  lifetime?: AbortSignal,
): PoCodemodeNamespace {
  const approval = createArtifactMoveApproval(options, space);
  return {
    name: 'artifacts',
    access: { effect: 'write' },
    summary: 'Move a current-session artifact into a space, only when the person asks.',
    declarations: `declare const artifacts: {
  /** space is a space id, Personal when left out. Never overwrites. partial means the space copy exists and the session copy was kept. */
  moveToSpace(input: { path: string; space?: string }): Promise<{ path: string; reference: string; partial?: string }>;
  /** Older name for moveToSpace into Personal. */
  moveToHost(input: { path: string }): Promise<{ path: string; reference: string; partial?: string }>;
};`,
    approval: { moveToSpace: approval, moveToHost: approval },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Artifacts namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const moveToSpace = async (input: unknown, name: string) => {
        const started = Date.now();
        const base = {
          name,
          tool: ARTIFACT_MOVE_TOOL,
          args: Check(ArtifactMoveInputSchema, input) ? { ...input } : {},
        };
        const assertAvailable = () => {
          if (disposed) throw new Error('Artifacts namespace run is disposed.');
          options.assertAvailable();
        };
        try {
          const signal = lifetime ? AbortSignal.any([lifetime, run.signal]) : run.signal;
          const value = await move({ ...options, assertAvailable }, space(), input, signal);
          run.record?.({ ...base, ok: true, ms: Date.now() - started, result: result(detached(value)) });
          return value;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          run.record?.({
            ...base,
            ok: false,
            ms: Date.now() - started,
            error: message,
            result: { content: [{ type: 'text', text: message }] },
          });
          throw error;
        }
      };
      return {
        moveToSpace: (input: unknown) => moveToSpace(input, 'artifacts.moveToSpace'),
        moveToHost: (input: unknown) => moveToSpace(input, 'artifacts.moveToHost'),
      };
    },
  };
}

/**
 * The move exists only while po-space is bound: without it there is no space to move to, so the tool is withdrawn
 * and the namespace is not registered.
 */
export function createArtifactActions(agent: PoHeadlessHostService | undefined, options: ArtifactNamespaceOptions) {
  let space: PoSpaceService | undefined;
  const listeners = new Set<() => void>();
  const setSpace = (next: PoSpaceService | undefined) => {
    space = next;
    for (const listener of listeners) listener();
  };
  const tool = defineTool({
    // Generic JSON result cards are sufficient for this move receipt on both clients.
    // web-plugin-tool-renderers: ignore artifacts_move_to_space
    name: ARTIFACT_MOVE_TOOL,
    label: 'Move artifact to a space',
    description:
      'Move one current-session artifact into a space (Personal unless a space id is given) only when the person asks. Never overwrites.',
    approval: createArtifactMoveApproval(options, () => space),
    parameters: ArtifactMoveInputSchema,
    executionMode: 'serial',
    async execute(input, execution) {
      return result(await move(options, space, input, execution.signal));
    },
  });
  const restriction = {
    source: '@agimon-ai/po-artifact/space',
    controlledTools: [tool.name],
    restrict: (): PoHeadlessToolRestriction => (space ? {} : { excludedTools: [tool.name] }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  /** Follows po-space and po-codemode in `scope`; the returned stop withdraws both. */
  const bind = (scope: Pick<PoServerScopeService, 'follow'>): (() => void) =>
    scope.follow(PO_SPACE_CONTRACT, (found) => {
      setSpace(found);
      const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        if (!agent) return undefined;
        const lifetime = new AbortController();
        const registration = codemode.register(
          '@agimon-ai/po-artifact',
          createArtifactNamespace(
            {
              ...options,
              assertAvailable() {
                lifetime.signal.throwIfAborted();
                options.assertAvailable();
                agent.assertActive('@agimon-ai/po-artifact');
              },
            },
            () => space,
            lifetime.signal,
          ),
        );
        const withdrawn = agent.registerToolRestriction({ excludedTools: [tool.name] });
        return () => {
          lifetime.abort();
          withdrawn.dispose();
          registration.dispose();
        };
      });
      return () => {
        stopCodemode();
        if (space === found) setSpace(undefined);
      };
    });
  return { tool, restriction, bind, space: () => space };
}
