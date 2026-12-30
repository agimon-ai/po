import { layerFromText, writePoConfigValuesAsync } from '@agimon-ai/po-config';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import { readCheckEdits, workflowConfigPath } from '../workflowRecoverySettings';
import type { WorkflowRecoveryPolicy } from '../workflowRecoverySettings/type';
import type {
  WorkflowSettingsFile,
  WorkflowSettingsOptions,
  WorkflowSettingsReloadResult,
  WorkflowSettingsScope,
  WorkflowSettingsView,
  WorkflowSettingsWriteResult,
} from './type';

const CHECK_EDITS_KEY = ['workflows', 'recovery', 'checkEdits'] as const;
const SHARED = 'every session on this host';
const OWN = 'this session only';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Execution and approval share one validator: `null` removes the file's value, so the next layer applies. */
export function parseWorkflowSettingsEdit(input: unknown): {
  scope: WorkflowSettingsScope;
  checkEdits: boolean | null;
} {
  const change = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (change.scope !== 'host' && change.scope !== 'workspace')
    throw new WorkflowConfigurationError({ message: "scope must be 'host' or 'workspace'." });
  if (typeof change.checkEdits !== 'boolean' && change.checkEdits !== null)
    throw new WorkflowConfigurationError({ message: 'checkEdits must be true, false, or null to remove the value.' });
  return { scope: change.scope, checkEdits: change.checkEdits };
}

/**
 * The `workflows.recovery` setting, shared by the admin namespace. A write persists first and then refreshes the
 * host-wide copy, so every assistant's next recovery uses it; a hand edit waits for `reload()`.
 */
export function createWorkflowSettings({ runtime, settings }: WorkflowSettingsOptions) {
  const snapshot = async (scope: WorkflowSettingsScope, path: string) => {
    const source = scope === 'host' ? runtime.hostConfig?.() : runtime.workspaceConfig?.();
    if (!source || source.path !== path)
      throw new WorkflowConfigurationError({ message: 'Config source unavailable for ' + path });
    const layer = await source.read({ lenient: true });
    // Validate the same scoped bytes we pin, including rejected values omitted by lenient parsing.
    const current = await readCheckEdits({ ...source, read: async () => layer }, path);
    return { path, current, expectedHash: layerFromText(path, layer.text).hash };
  };

  const readFile = async (scope: WorkflowSettingsScope, path: string): Promise<WorkflowSettingsFile> => {
    try {
      const source = scope === 'host' ? runtime.hostConfig?.() : runtime.workspaceConfig?.();
      const checkEdits = await readCheckEdits(source, path);
      return checkEdits === undefined ? { path } : { path, checkEdits };
    } catch (error) {
      return { path, error: errorText(error) };
    }
  };

  const fileFor = (scope: WorkflowSettingsScope): string => {
    const files = settings().files(runtime);
    if (scope === 'host') return files.host;
    if (files.workspace === undefined)
      throw new WorkflowConfigurationError({
        message: 'This session has no workspace config.yaml apart from the host one. Use host.',
      });
    return files.workspace;
  };

  const appliesTo = (): WorkflowSettingsWriteResult['appliesTo'] => (settings().shared ? SHARED : OWN);

  return {
    async read(): Promise<WorkflowSettingsView> {
      const copy = settings();
      const files = copy.files(runtime);
      const host = await readFile('host', files.host);
      const workspace = files.workspace === undefined ? undefined : await readFile('workspace', files.workspace);
      // The same order the shared copy reads in: a workspace value hides the host file entirely.
      const layer = (
        file: WorkflowSettingsFile | undefined,
        source: 'workspace' | 'host',
      ): WorkflowRecoveryPolicy | undefined =>
        file?.error !== undefined
          ? { checkEdits: true, source: 'unreadable', error: file.error }
          : file?.checkEdits !== undefined
            ? { checkEdits: file.checkEdits, source }
            : undefined;
      const saved = layer(workspace, 'workspace') ??
        layer(host, 'host') ?? { checkEdits: false, source: 'default' as const };
      const active = await copy.policy(runtime);
      return {
        host,
        ...(workspace ? { workspace } : {}),
        active,
        saved,
        reloadNeeded: active.checkEdits !== saved.checkEdits || active.source !== saved.source,
        shared: copy.shared,
      };
    },

    /** Current and new values for the approval card, read without writing. */
    async approvalDetails(input: unknown) {
      const { scope } = parseWorkflowSettingsEdit(input);
      return snapshot(scope, fileFor(scope));
    },

    async reloadDetails() {
      const { host, workspace } = settings().files(runtime);
      const hostLayer = await snapshot('host', host);
      const workspaceLayer = workspace === undefined ? undefined : await snapshot('workspace', workspace);
      const active = await settings().policy(runtime);
      const saved: WorkflowRecoveryPolicy =
        workspaceLayer?.current !== undefined
          ? { source: 'workspace', checkEdits: workspaceLayer.current }
          : hostLayer.current !== undefined
            ? { source: 'host', checkEdits: hostLayer.current }
            : { source: 'default', checkEdits: false };
      return { host: hostLayer, workspace: workspaceLayer, active, saved, appliesTo: appliesTo() };
    },

    async set(input: unknown, approved?: { path: string; expectedHash: string }): Promise<WorkflowSettingsWriteResult> {
      const { scope, checkEdits } = parseWorkflowSettingsEdit(input);
      const path = fileFor(scope);
      if (approved && approved.path !== path)
        throw new WorkflowConfigurationError({ message: 'The approved settings path changed.' });
      const source = scope === 'host' ? runtime.hostConfig?.() : runtime.workspaceConfig?.();
      if (!source || source.path !== path)
        throw new WorkflowConfigurationError({ message: 'Config source unavailable for ' + path });
      await writePoConfigValuesAsync(
        runtime.fs,
        path,
        [
          checkEdits === null
            ? { keyPath: [...CHECK_EDITS_KEY] }
            : { keyPath: [...CHECK_EDITS_KEY], value: checkEdits },
        ],
        runtime.ioContext,
        {
          path: workflowConfigPath(runtime),
          expectedHash: approved?.expectedHash,
          scope: scope === 'host' ? 'host' : 'repository',
        },
      );
      // Saved now; whether assistants use it depends on the refresh below, reported separately.
      const result = { scope, path, checkEdits, saved: true as const, appliesTo: appliesTo() };
      try {
        const { failed } = await settings().refresh(
          runtime,
          scope === 'host' ? { scope: 'host' } : { scope: 'workspace', file: path },
        );
        if (failed.length === 0) return { ...result, active: true };
        return { ...result, active: false, error: `Saved, but not yet active: ${failed[0]!.error}` };
      } catch (error) {
        return { ...result, active: false, error: `Saved, but not yet active: ${errorText(error)}` };
      }
    },

    /** Loads hand edits and Settings page saves into the shared copy. Writes nothing. */
    async reload(): Promise<WorkflowSettingsReloadResult> {
      const { refreshed, failed } = await settings().refresh(runtime, { scope: 'host' });
      return { refreshed, failed, appliesTo: appliesTo() };
    },
  };
}

export type WorkflowSettings = ReturnType<typeof createWorkflowSettings>;
