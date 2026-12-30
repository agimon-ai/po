// Pi-compatible entry point for the OMP Claude bridge: config load, session
// lifecycle hooks, provider, and optional AskClaude tool registration.
// Core provider behavior remains sourced from omp-claude-bridge.

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { registerAskClaudeTool } from './askclaude.js';
import { loadConfig } from './config.js';
import { PROVIDER_ID } from './convert.js';
import type { BridgeLogger } from './debug.js';
import type { BridgeHost } from './host.js';
import { MODELS, applyLongContext } from './models.js';
import { poClaudePrompt, toPromptArray, type HarnessPrompt } from './prompt.js';
import { createStreamClaudeAgentSdk, type HostRuntime, type ProviderSessionLifecycle } from './provider.js';
import { createRuntime } from './runtime.js';
import { piHost } from './src/bin/piHost.js';

export interface ClaudeBridgeMount {
  name: string;
  provider: {
    baseUrl: string;
    apiKey: string;
    api: string;
    models: typeof MODELS;
    streamSimple: ReturnType<typeof createStreamClaudeAgentSdk>;
  };
  attach(pi: ExtensionAPI): void;
  runtime: ReturnType<typeof createRuntime>;
}

export type { BridgeFs, BridgeHost, BridgePath } from './host.js';
export type { HostRuntime, ProviderSessionLifecycle } from './provider.js';

export interface ClaudeBridgeScope {
  cwd: string;
  /** Injected host capabilities (fs, path, cwd, env, homeDir, sha256Hex). */
  host?: BridgeHost;
  /** Optional injected bridge logger (defaults to host-backed LogSink logger). */
  logger?: BridgeLogger;
  /** Optional host stop/dispose hooks, feature-detected per member. */
  lifecycle?: ProviderSessionLifecycle;
  /** Optional host Effect runtime for async query teardown. */
  hostRuntime?: HostRuntime;
}

export function createClaudeBridgeProvider({
  cwd,
  host = piHost,
  logger,
  prompt,
  lifecycle,
  hostRuntime,
}: ClaudeBridgeScope & { prompt?: HarnessPrompt }): ClaudeBridgeMount {
  const runtime = createRuntime(host, logger);
  const config = loadConfig(cwd, host, host.homeDir(), runtime.logger);
  runtime.logger.debug('loadConfig:', {
    askClaude: config.askClaude?.enabled !== false,
    sources: config.provider?.settingSources,
  });
  runtime.providerSettings = config.provider ?? {};
  runtime.longContextSettings = {
    plan: runtime.providerSettings.plan ?? 'pro',
    longContextExtraUsage: runtime.providerSettings.longContextExtraUsage ?? false,
  };
  runtime.askClaudeToolName = config.askClaude?.name ?? 'AskClaude';

  const registeredModels = applyLongContext(MODELS, runtime.longContextSettings);
  const streamClaudeAgentSdk = createStreamClaudeAgentSdk(runtime, { cwd, prompt, lifecycle, hostRuntime });
  const provider = {
    baseUrl: PROVIDER_ID,
    apiKey: 'not-used',
    api: PROVIDER_ID,
    models: registeredModels,
    streamSimple: streamClaudeAgentSdk,
  };

  function attach(pi: ExtensionAPI) {
    pi.on('session_start', (event, ctx) => {
      runtime.ui = ctx.ui;
      runtime.cachedSystemPrompt = toPromptArray(ctx.getSystemPrompt());
      if (event.reason === 'new' || event.reason === 'resume' || event.reason === 'fork') {
        streamClaudeAgentSdk.resetSession();
      }
    });
    pi.on('agent_end', () => runtime.logger.flush());
    pi.on('session_shutdown', async (_event, ctx) => {
      await streamClaudeAgentSdk.shutdownSession(ctx.sessionManager.getSessionId());
      await runtime.logger.flush();
    });

    // pi applies a model switch at the next turn of a running agent loop, after
    // tool results. turn_start fires once the new model is in place, so a bridge
    // query still waiting on those results is released here instead of hanging.
    pi.on('turn_start', (_event, ctx) => {
      streamClaudeAgentSdk.releaseStaleQueries(ctx.model, ctx.sessionManager.getSessionId());
    });

    // Pi owns compaction. Mark the mirrored Claude Code session for rebuilding
    // after Pi changes its message history.
    const markRebuild = (event: string) => {
      if (runtime.sessions.current) {
        runtime.logger.debug(
          `${event}: marking needsRebuild on session ${runtime.sessions.current.sessionId.slice(0, 8)}`,
        );
        runtime.sessions.markRebuild();
      }
    };
    pi.on('session_compact', () => markRebuild('session_compact'));
    pi.on('session_tree', () => markRebuild('session_tree'));

    // --- AskClaude tool ---
    if (config.askClaude?.enabled !== false) {
      registerAskClaudeTool(pi, runtime, config);
    }
  }
  return { name: PROVIDER_ID, provider, attach, runtime };
}

export function createPoClaudeProvider(scope: ClaudeBridgeScope): ClaudeBridgeMount {
  return createClaudeBridgeProvider({ ...scope, prompt: poClaudePrompt });
}

export function registerClaudeBridge(
  pi: ExtensionAPI,
  { cwd, host = piHost, logger }: { cwd?: string; host?: BridgeHost; logger?: BridgeLogger } = {},
) {
  const bridge = createClaudeBridgeProvider({ cwd: cwd ?? host.cwd(), host, logger });
  bridge.attach(pi);
  pi.registerProvider(bridge.name, bridge.provider);
  return bridge.runtime;
}

export { registerClaudeBridge as default };
