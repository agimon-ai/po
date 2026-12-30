import {
  globalPoConfigPath,
  parsePoConfig,
  repositoryPoConfigPath,
  type HostConfigService,
  type WorkspaceConfigService,
} from '@agimon-ai/po-config';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Layer, Ref } from 'effect';

import { WorkflowConfigurationError } from '../../dataTypes/workflowErrors';
import { WorkflowRecoverySettingsRef } from '../workflowLayers';
import type {
  WorkflowRecoveryPolicy,
  WorkflowRecoverySettingFiles,
  WorkflowRecoverySettings,
  WorkflowRecoverySettingsRefresh,
  WorkflowRecoverySettingsRuntime,
} from './type';

/**
 * The host-wide copy of `workflows.recovery`, bound by the host root and resolved by every session root through
 * `po/server-scope`. A root-local value would stay in the host root and leave each session its own copy.
 */
export const WORKFLOW_RECOVERY_SETTINGS_CONTRACT = defineServiceContract<WorkflowRecoverySettings>()(
  'po/workflow-recovery-settings',
  {
    scope: 'host',
    description: 'Read and reload host and workspace workflow recovery edit-check settings.',
  },
);

interface Entry {
  readonly files: WorkflowRecoverySettingFiles;
  workspaceConfig: WorkflowRecoverySettingsRuntime['workspaceConfig'];
  value: Promise<WorkflowRecoveryPolicy>;
  /** Only the newest read may publish, so a slow earlier read never overwrites a later one. */
  sequence: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readCheckEditsEffect(
  source: HostConfigService | WorkspaceConfigService | undefined,
  file: string,
): Effect.Effect<boolean | undefined, WorkflowConfigurationError> {
  return Effect.gen(function* () {
    if (!source || source.path !== file) {
      return yield* new WorkflowConfigurationError({
        message: 'Config source unavailable for ' + file,
        code: 'WORKFLOW_CONFIG_SOURCE_UNAVAILABLE',
        context: { file },
      });
    }
    const { text, settings } = yield* Effect.tryPromise({
      try: () => source.read({ lenient: true }),
      catch: (cause) =>
        new WorkflowConfigurationError({
          message: errorText(cause),
          code: 'WORKFLOW_CONFIG_READ_FAILED',
          context: { file },
          cause,
        }),
    });
    // A lenient read leaves a rejected value out; a rejected workflows value is still this setting's error to report.
    const rejected =
      text === undefined
        ? undefined
        : parsePoConfig(text, file, { lenient: true }).diagnostics.find(
            (diagnostic) =>
              diagnostic.kind === 'invalid-value' &&
              (diagnostic.path === '<root>' ||
                diagnostic.path === 'workflows' ||
                diagnostic.path.startsWith('workflows.')),
          );
    if (rejected) {
      return yield* new WorkflowConfigurationError({
        message: rejected.message,
        code: 'WORKFLOW_CONFIG_INVALID_VALUE',
        context: { file, path: rejected.path },
      });
    }
    return settings.workflows?.recovery?.checkEdits;
  });
}

export async function readCheckEdits(
  source: HostConfigService | WorkspaceConfigService | undefined,
  file: string,
): Promise<boolean | undefined> {
  if (!source || source.path !== file) {
    throw new WorkflowConfigurationError({
      message: 'Config source unavailable for ' + file,
      code: 'WORKFLOW_CONFIG_SOURCE_UNAVAILABLE',
      context: { file },
    });
  }
  const { text, settings } = await source.read({ lenient: true });
  // A lenient read leaves a rejected value out; a rejected workflows value is still this setting's error to report.
  const rejected =
    text === undefined
      ? undefined
      : parsePoConfig(text, file, { lenient: true }).diagnostics.find(
          (diagnostic) =>
            diagnostic.kind === 'invalid-value' &&
            (diagnostic.path === '<root>' ||
              diagnostic.path === 'workflows' ||
              diagnostic.path.startsWith('workflows.')),
        );
  if (rejected) {
    throw new WorkflowConfigurationError({
      message: rejected.message,
      code: 'WORKFLOW_CONFIG_INVALID_VALUE',
      context: { file, path: rejected.path },
    });
  }
  return settings.workflows?.recovery?.checkEdits;
}

async function readPolicy(
  runtime: WorkflowRecoverySettingsRuntime,
  files: WorkflowRecoverySettingFiles,
  workspaceConfig: WorkflowRecoverySettingsRuntime['workspaceConfig'],
): Promise<WorkflowRecoveryPolicy> {
  const workspace =
    files.workspace === undefined ? undefined : await readCheckEdits(workspaceConfig?.(), files.workspace);
  if (workspace !== undefined) return { checkEdits: workspace, source: 'workspace' };
  const host = await readCheckEdits(runtime.hostConfig?.(), files.host);
  if (host !== undefined) return { checkEdits: host, source: 'host' };
  return { checkEdits: false, source: 'default' };
}

export function workflowConfigPath(runtime: WorkflowRecoverySettingsRuntime) {
  if (!runtime.path)
    throw new WorkflowConfigurationError({ message: 'Workflow settings require a host Path service.' });
  return runtime.path;
}

export function workflowRecoverySettingFiles(runtime: WorkflowRecoverySettingsRuntime): WorkflowRecoverySettingFiles {
  const host =
    runtime.hostConfig?.()?.path ??
    globalPoConfigPath(runtime.homeDirectory, runtime.baseEnvironment, workflowConfigPath(runtime));
  if (!runtime.workspaceConfig) return { host };
  const workspace =
    runtime.workspaceConfig()?.path ??
    repositoryPoConfigPath(runtime.cwd, runtime.baseEnvironment, workflowConfigPath(runtime));
  // A session rooted at Po's home reads its config file as the host layer only.
  return workspace === host ? { host } : { host, workspace };
}

/** `shared` is false for the copy a session builds when its host provides none. */
export function createWorkflowRecoverySettings(shared: boolean): WorkflowRecoverySettings {
  const entries = new Map<string, Entry>();
  const keyOf = (files: WorkflowRecoverySettingFiles) => `${files.host}\n${files.workspace ?? ''}`;

  return {
    shared,
    files: workflowRecoverySettingFiles,
    policy(runtime) {
      const files = workflowRecoverySettingFiles(runtime);
      const key = keyOf(files);
      const existing = entries.get(key);
      if (existing) {
        existing.workspaceConfig = runtime.workspaceConfig;
        return existing.value;
      }
      // A first read that fails checks edits, and says why; it is retried on the next refresh.
      const value = readPolicy(runtime, files, runtime.workspaceConfig).catch(
        (error: unknown): WorkflowRecoveryPolicy => ({
          checkEdits: true,
          source: 'unreadable',
          error: errorText(error),
        }),
      );
      entries.set(key, { files, workspaceConfig: runtime.workspaceConfig, value, sequence: 0 });
      return value;
    },
    async refresh(runtime, change): Promise<WorkflowRecoverySettingsRefresh> {
      const affected = [...entries.values()].filter(
        (entry) => change.scope === 'host' || entry.files.workspace === change.file,
      );
      const failed: { file: string; error: string }[] = [];
      let refreshed = 0;
      await Promise.all(
        affected.map(async (entry) => {
          const sequence = ++entry.sequence;
          try {
            // A host reload must use each workspace's own source, not the Help session's.
            if (entry.files.workspace && runtime.workspaceConfig?.()?.path === entry.files.workspace)
              entry.workspaceConfig = runtime.workspaceConfig;
            const next = await readPolicy(runtime, entry.files, entry.workspaceConfig);
            if (entry.sequence === sequence) entry.value = Promise.resolve(next);
            refreshed += 1;
          } catch (error) {
            // Keep the last good value rather than publish one read from half the files.
            failed.push({ file: entry.files.workspace ?? entry.files.host, error: errorText(error) });
          }
        }),
      );
      return { refreshed, failed };
    },
  };
}

export const WorkflowRecoverySettingsRefLayer = (shared = true) =>
  Layer.effect(
    WorkflowRecoverySettingsRef,
    Ref.make<WorkflowRecoverySettings | undefined>(createWorkflowRecoverySettings(shared)),
  );
