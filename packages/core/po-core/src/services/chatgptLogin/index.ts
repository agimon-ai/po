/*
 * Portions of this file are adapted from OpenAI Codex at commit 5ecb3afd1b, by way of po-voice.
 * Copyright OpenAI. Licensed under the Apache License, Version 2.0.
 */

import type { FileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES } from '@agimon-ai/po-provider';
import { chatgptCredentials } from '@agimon-ai/po-provider/chatgptAuth';
import {
  codexFeatureAuth,
  registerCodexOAuth,
  type CodexAuthFileStore,
  type CodexOAuthTimingSafeEqual,
} from '@agimon-ai/po-provider/codex';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

import { AUTH_FILE, MODELS_FILE, piAgentDirectory } from '../piSettings';

function fileSystemAuthStore(fileSystem: FileSystem): CodexAuthFileStore {
  return {
    async read(authPath) {
      const read = await fileSystem.readTextFile(authPath, BACKGROUND_CONTEXT);
      if (!read.ok) return {};
      try {
        const parsed: unknown = JSON.parse(read.value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, never>) : {};
      } catch {
        return {};
      }
    },
    async write(authPath, entries) {
      const written = await fileSystem.writeFile(authPath, `${JSON.stringify(entries, null, 2)}\n`, BACKGROUND_CONTEXT);
      if (!written.ok) throw new Error(written.error.message);
    },
  };
}

/**
 * Reads the shared OpenAI Codex sign-in outside a session (Voice runs at the hub). It opens the same auth.json
 * a session uses; Pi's file lock keeps refreshes from different runtimes from racing.
 */
export function createCodexAuthReader(options: {
  environment?: Readonly<Record<string, string | undefined>>;
  homeDirectory: string;
  path: {
    readonly join: (...paths: ReadonlyArray<string>) => string;
    readonly resolve: (...paths: ReadonlyArray<string>) => string;
  };
  requiredScopes?: readonly string[];
  fileSystem?: FileSystem;
  authStore?: CodexAuthFileStore;
  timingSafeEqual?: CodexOAuthTimingSafeEqual;
}) {
  const authStore = options.authStore ?? (options.fileSystem ? fileSystemAuthStore(options.fileSystem) : undefined);
  let loading: Promise<{ runtime: ModelRuntime; authPath: string }> | undefined;
  const load = (): Promise<{ runtime: ModelRuntime; authPath: string }> => {
    loading ??= (async () => {
      const { path } = options;
      const directory = piAgentDirectory(options.environment ?? {}, options.homeDirectory, path);
      const authPath = path.join(directory, AUTH_FILE);
      const created = await ModelRuntime.create({
        authPath,
        modelsPath: path.join(directory, MODELS_FILE),
        refreshOnCreate: false,
      });
      registerCodexOAuth(created, options.timingSafeEqual ? { timingSafeEqual: options.timingSafeEqual } : {});
      return { runtime: created, authPath };
    })().catch((error: unknown) => {
      loading = undefined; // A failed open is retried on the next use rather than pinned.
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    });
    return loading;
  };
  // Sign-in happens in another runtime (the Providers page or a session), so re-read the file first.
  const fresh = async (signal?: AbortSignal) => {
    const loaded = await load();
    await loaded.runtime.refresh({
      allowNetwork: false,
      providers: [CODEX_PROVIDER_ID],
      ...(signal ? { signal } : {}),
    });
    return loaded;
  };
  return {
    /** Whether the shared sign-in exists on disk. No network call; the same check `credentials` runs first. */
    async signedIn(signal?: AbortSignal): Promise<boolean> {
      const { runtime } = await fresh(signal);
      return runtime.isUsingSubscription(CODEX_PROVIDER_ID);
    },
    async credentials(loginMessage: string, signal?: AbortSignal): Promise<{ token: string; accountId: string }> {
      const { runtime, authPath } = await fresh(signal);
      const source = codexFeatureAuth({
        modelRuntime: runtime,
        authPath,
        ...(authStore ? { readAuthFile: (filePath) => authStore.read(filePath) } : {}),
        requiredScopes: options.requiredScopes ?? PO_CODEX_CONNECTOR_SCOPES,
      });
      return chatgptCredentials(source, loginMessage, signal);
    },
  };
}
