import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage, type PoLangService } from '@agimon-ai/po-core/locale';

import type { createArtifactAdmin } from '../artifactAdmin';

export interface ArtifactAdminNamespaceOptions {
  readonly sessionId: string;
  readonly translate?: (key: string, fallback: string, vars?: Parameters<PoLangService['t']>[3]) => string;
  readonly admin: ReturnType<typeof createArtifactAdmin>;
  assertAvailable(): void;
}

const WRITES = new Set(['setParent', 'clearParent']);

const DECLARATIONS = `declare const artifactAdmin: {
  /** The workspace's configured artifact parent (relative to the workspace), if any. */
  settings(): Promise<{ parent?: string; file: string; appliesTo: 'new sessions' }>;
  /** Person approves. Sessions created after this use <workspace>/<parent>/<session id>; existing sessions keep their folder and no files move. */
  setParent(input: { parent: string }): Promise<{ parent?: string; file: string; appliesTo: 'new sessions' }>;
  /** Person approves. New sessions return to the default artifact location. */
  clearParent(): Promise<{ parent?: string; file: string; appliesTo: 'new sessions' }>;
};`;

/** Help mode only: read and change the workspace's artifact parent. Writes ask the person and run for the main agent. */
export function createArtifactAdminNamespace(options: ArtifactAdminNamespaceOptions): PoCodemodeNamespace {
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const policy = (set: boolean): PoApprovalPolicy => ({
    requirement: 'human',
    async resolve([input]) {
      return [set ? { parent: await options.admin.check(input) } : {}];
    },
    async describe(input) {
      const current = (await options.admin.settings()).parent;
      const parent = set ? (input as { parent: string }).parent : undefined;
      return {
        source: t('artifact.approval.source', 'Files'),
        title: set
          ? t('artifact.approval.setFolder', 'Set the artifact folder for new sessions')
          : t('artifact.approval.defaultFolder', 'Use the default artifact folder for new sessions'),
        summary: t(
          'artifact.approval.folderSummary',
          'Changes the workspace config.yaml. Only sessions created afterwards use it; existing sessions keep their folder and no files are moved.',
        ),
        details: [
          {
            label: t('artifact.approval.parent', 'Parent (relative to workspace)'),
            value: parent ?? t('artifact.approval.defaultLocation', 'Default location'),
          },
          {
            label: t('artifact.approval.currently', 'Currently'),
            value: current ?? t('artifact.approval.defaultLocation', 'Default location'),
          },
        ],
      };
    },
  });
  return {
    name: 'artifactAdmin',
    summary:
      'Help mode only: read or set the workspace folder that new sessions keep artifacts in. The person approves every write. Load codemode-how-to-artifact-admin first.',
    declarations: DECLARATIONS,
    approval: { setParent: policy(true), clearParent: policy(false) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('artifactAdmin belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (member: string) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This code-mode run is over.');
        options.assertAvailable();
        if (WRITES.has(member) && run.caller !== 'main')
          throw new Error(`artifactAdmin.${member} needs the main agent.`);
      };
      const call = async (member: string, action: () => Promise<unknown>) => {
        check(member);
        const result = await action();
        if (!WRITES.has(member)) check(member);
        return JSON.parse(JSON.stringify(result ?? null)) as unknown;
      };
      return {
        settings: () => call('settings', () => options.admin.settings()),
        setParent: (input: unknown) => call('setParent', () => options.admin.setParent(input)),
        clearParent: () => call('clearParent', () => options.admin.clearParent()),
      };
    },
  };
}
