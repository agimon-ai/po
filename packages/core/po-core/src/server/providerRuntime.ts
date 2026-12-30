import type { FileSystem } from '@agimon-ai/po-agent/env';
import {
  registerCodexOAuth,
  type CodexOAuthListenForCode,
  type CodexOAuthTimingSafeEqual,
} from '@agimon-ai/po-provider/codex';
import { createHostProviderRuntime as createProviderRuntime } from '@agimon-ai/po-provider/piRuntime';
import type { Path } from 'effect';

import type { PoPiExtensionSupport } from '../schemas/piExtensionSupport';
import type { ReadModelSettings } from '../schemas/platform';
import type { HostModelRuntime } from '../services/nodeModelDependencies';
import { AUTH_FILE, MODELS_FILE, piAgentDirectory } from '../services/piSettings';

/** Machine-owned credentials and providers, shared by settings and the model gateway. */
export async function createHostProviderRuntime(
  options: HostProviderRuntimeOptions,
): Promise<HostModelRuntime['runtime']> {
  return (await createHostModelRuntime(options)).runtime;
}

interface HostProviderRuntimeOptions {
  path: Pick<Path.Path, 'join' | 'resolve'>;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  modelSettings: ReadModelSettings;
  onNotice: (message: string) => void;
  requestedScopes?: () => readonly string[];
  /** The host's admitted filesystem, for provider-package manifests. */
  files: Pick<FileSystem, 'readTextFile'>;
  piExtensionSupport?: PoPiExtensionSupport;
  /** Host-bound loopback callback server for Codex OAuth. */
  listenForCode?: CodexOAuthListenForCode;
  /** Host-native constant-time byte comparison for Codex OAuth state verification. */
  timingSafeEqual?: CodexOAuthTimingSafeEqual;
}

/** The host runtime with the agent directory and provider-extension paths it loaded, so Native sessions can share it. */
export async function createHostModelRuntime(options: HostProviderRuntimeOptions): Promise<HostModelRuntime> {
  const { path, homeDirectory, environment, onNotice, requestedScopes, files, listenForCode, timingSafeEqual } =
    options;
  const directory = piAgentDirectory(environment, homeDirectory, path);
  const authPath = path.join(directory, AUTH_FILE);
  // Machine scope has no project, so home stands in for Pi's cwd.
  const cwd = homeDirectory;
  let extensionPaths: string[] = [];
  const runtime = await createProviderRuntime({
    authPath,
    modelsPath: path.join(directory, MODELS_FILE),
    async register(created) {
      registerCodexOAuth(created, {
        ...(requestedScopes ? { requestedScopes } : {}),
        ...(listenForCode ? { listenForCode } : {}),
        ...(timingSafeEqual ? { timingSafeEqual } : {}),
      });
      if (!options.piExtensionSupport) return;
      extensionPaths = [
        ...new Set(
          await options.piExtensionSupport.resolveProviderPackageEntries({
            cwd,
            agentDir: directory,
            packages: (await options.modelSettings()).packages,
            onNotice,
          }),
        ),
      ];
      await options.piExtensionSupport.preload({
        cwd,
        agentDir: directory,
        models: created,
        extensionPaths,
        files,
        onNotice,
      });
    },
  });
  return { runtime, agentDir: directory, extensionPaths };
}
