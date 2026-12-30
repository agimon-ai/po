#!/usr/bin/env node
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_CLOUD_ORIGIN } from '@agimon-ai/po-core/cloudOrigin';
import { acquireBrokerLock, releaseBrokerLock, type BrokerLockOwnership } from '@agimon-ai/po-host-node';
import { initializeRuntimeEnvironment, NAMED_ENVIRONMENT_PORTS } from '@agimon-ai/po-host-node/runtimeEnvironment';
import { Deferred, Effect } from 'effect';

import type { HeadlessProcess } from '../adapters/headlessProcess';
import type { LocalAccountMode } from '../adapters/httpServer';
import type { OrgPluginLibraryBridgeHandle } from '../adapters/orgPluginLibraryBridge';
import { serveSummary } from '../services/serveSummary';
import type { BrowserAccount } from '../types/browserAccount';
import { ACCOUNT_RELAY_ENABLED } from '../types/cloud';

const DESKTOP_HANDSHAKE_TIMEOUT_MS = 3_000;

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]';
}

function timingSafeEqualsText(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf);
}

async function negotiateDesktopLaunchAuthority(
  expectedHeadlessOrigin: string,
  expectedCloudKey: string | undefined,
): Promise<{ authorized: boolean; isAuthorized: () => boolean }> {
  if (!expectedCloudKey || !process.connected || typeof process.send !== 'function') {
    return { authorized: false, isAuthorized: () => false };
  }
  let authorized = false;
  await Effect.runPromise(
    Effect.callback<void>((resume) => {
      const finish = () => {
        clearTimeout(timer);
        process.off('message', onMessage);
        process.off('disconnect', onDisconnect);
        resume(Effect.void);
      };
      const onDisconnect = () => {
        authorized = false;
        finish();
      };
      const onMessage = (value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        const message = value as Record<string, unknown>;
        if (message.type !== 'po:desktop-launch:authorize' || message.version !== 1) return;
        if (
          typeof message.headlessOrigin === 'string' &&
          message.headlessOrigin === expectedHeadlessOrigin &&
          typeof message.cloudKey === 'string' &&
          timingSafeEqualsText(message.cloudKey, expectedCloudKey)
        ) {
          authorized = true;
        }
        finish();
      };
      const timer = setTimeout(finish, DESKTOP_HANDSHAKE_TIMEOUT_MS);
      process.on('message', onMessage);
      process.on('disconnect', onDisconnect);
      process.send?.({ type: 'po:desktop-launch:ready', version: 1 });
      return Effect.sync(() => {
        clearTimeout(timer);
        process.off('message', onMessage);
        process.off('disconnect', onDisconnect);
      });
    }),
  );
  if (authorized) {
    process.once('disconnect', () => {
      authorized = false;
    });
  }
  return { authorized, isAuthorized: () => authorized && process.connected };
}

function notice(message: string): void {
  process.stderr.write(`[po-web] ${message}\n`);
}

async function main(): Promise<void> {
  const selected = initializeRuntimeEnvironment(import.meta.url, { env: process.env });
  const root = selected?.checkoutRoot;
  if (root) {
    const target = path.join(root, 'packages/clients/po-web/dist/bin/serve.mjs');
    let resolvedTarget: string;
    try {
      resolvedTarget = await fs.realpath(target);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') {
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
      throw new Error(`Local environment web build is missing: ${target}. Build @agimon-ai/po-web first.`);
    }
    if (resolvedTarget !== (await fs.realpath(fileURLToPath(import.meta.url)))) {
      await import(pathToFileURL(target).href);
      return;
    }
  }
  const { CLOUD_KEY_ENV, parseServeOptions, serveHelp } = await import('../services/serveOptions');
  let options;
  try {
    options = parseServeOptions(process.argv.slice(2));
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} Run po-web --help for usage.`);
  }
  if (options.help) {
    process.stdout.write(serveHelp());
    return;
  }
  async function webVersion() {
    const [{ ModuleLoader }, { createNodePlatformBaseLayer }, { Effect }, { packagedVersion }] = await Promise.all([
      import('@agimon-ai/po-contract'),
      import('@agimon-ai/po-host-node'),
      import('effect'),
      import('../adapters/packageVersion'),
    ]);
    const moduleLoader = await Effect.runPromise(
      Effect.serviceOption(ModuleLoader).pipe(Effect.provide(createNodePlatformBaseLayer())),
    );
    if (moduleLoader._tag !== 'Some') throw new Error('Missing ModuleLoader');
    return packagedVersion(process.env, path, moduleLoader.value);
  }

  const version = await webVersion();
  if (options.version) {
    process.stdout.write(`${version}\n`);
    return;
  }

  let orgLibraryDir: string | undefined;
  let brokerLock: BrokerLockOwnership | undefined;
  let localCloudAccount: BrowserAccount | undefined;
  let localCloudNonOwner = false;
  let activeBridge: OrgPluginLibraryBridgeHandle | undefined;
  let headless: HeadlessProcess | undefined;
  let server: Awaited<ReturnType<typeof import('../adapters/httpServer').serveWeb>> | undefined;
  let stopping = false;
  let startupActive = true;
  const startupDone = Deferred.makeUnsafe<void>();
  const finishStartup = () => {
    Deferred.doneUnsafe(startupDone, Effect.void);
  };
  const startupAbort = new AbortController();
  let cleanupPromise: Promise<void> | undefined;

  const cleanupResources = (): Promise<void> =>
    (cleanupPromise ??= (async () => {
      // Disarm the restart supervisor and close HTTP listener before releasing account/lock resources.
      const results = await Promise.allSettled([headless?.close(), server?.close()]);
      await localCloudAccount?.close({ preserveCredential: true });
      if (brokerLock && orgLibraryDir) {
        await releaseBrokerLock(orgLibraryDir, brokerLock);
        brokerLock = undefined;
      }
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
    })());

  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    notice('Stopping Po. Open sessions are saved first; this can take a few seconds.');
    setTimeout(() => {
      notice('presentation_shutdown cleanup=incomplete deadline_ms=30000');
      process.exit(1);
    }, 30_000);
    startupAbort.abort(new Error('Startup cancelled by signal.'));
    // Startup may still be awaiting frontend registration. Begin draining an existing worker now.
    if (startupActive) void headless?.close().catch((error: unknown) => notice(String(error)));
    const shutdown = startupActive
      ? Effect.runPromise(Deferred.await(startupDone)).then(() => cleanupResources())
      : cleanupResources();
    void shutdown.then(
      () => {
        notice('Po stopped.');
        process.exit(0);
      },
      (error: unknown) => {
        notice(error instanceof Error ? error.message : String(error));
        process.exit(1);
      },
    );
  };
  // Install signal handlers before the first fallible startup step so cancellation cleans up locks and token dirs.
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const environment = { ...process.env };
    const homeDirectory = environment.HOME ?? os.homedir();
    const { globalPoConfigDirectory, readPoConfig } = await import('@agimon-ai/po-config/config');
    const { createNodePlatform } = await import('@agimon-ai/po-host-node');
    const { BACKGROUND_CONTEXT } = await import('@agimon-ai/po-core/platform');
    const home = globalPoConfigDirectory(homeDirectory, environment, path);
    const config = await readPoConfig(createNodePlatform({ homeDirectory }).env(home), home, BACKGROUND_CONTEXT, {
      path,
      homeDirectory,
      environment,
    });
    const namedPorts = selected === undefined ? undefined : NAMED_ENVIRONMENT_PORTS[selected.name];
    options = parseServeOptions(process.argv.slice(2), {
      port: config.web?.port ?? namedPorts?.port,
      headlessPort: config.web?.headlessPort ?? namedPorts?.headlessPort,
      cloudKey: environment[CLOUD_KEY_ENV],
    });
    const { resolvePoLogLevel } = await import('@agimon-ai/po-contract/observability');
    const resolvedLogLevel = resolvePoLogLevel({
      cliLogLevel: options.logLevel,
      env: environment,
      configLogLevel: config.server?.logLevel,
      namedEnvironment: selected !== undefined,
    });
    if (resolvedLogLevel.invalidEnvValue !== undefined) {
      notice(`Ignoring invalid PO_LOG_LEVEL="${resolvedLogLevel.invalidEnvValue}"; using "${resolvedLogLevel.level}".`);
    }
    environment.PO_LOG_LEVEL = resolvedLogLevel.level;

    const { DEFAULT_HEADLESS_URL, ownsHeadlessProcess } = await import('../services/headlessLaunch');
    if (selected && (options.port === 0 || (ownsHeadlessProcess(options) && options.headlessPort === 0))) {
      throw new Error('Named environments require nonzero listener ports.');
    }
    const ownUrl = new URL(DEFAULT_HEADLESS_URL);
    if (options.headlessPort !== undefined) ownUrl.port = String(options.headlessPort);
    const headlessUrl = options.headlessUrl ?? ownUrl.origin;
    const ownsHeadless = ownsHeadlessProcess(options);
    const loopbackHost = isLoopbackHost(options.host);
    const desktopAuthority =
      !ownsHeadless && loopbackHost
        ? await negotiateDesktopLaunchAuthority(new URL(headlessUrl).origin, options.cloudKey)
        : { authorized: false, isAuthorized: () => false };

    const localAccountMode: LocalAccountMode =
      ownsHeadless && loopbackHost && !desktopAuthority.authorized
        ? 'standalone-broker'
        : !ownsHeadless && loopbackHost && desktopAuthority.authorized
          ? 'desktop-broker'
          : 'external-or-remote';

    const effectiveCloudKey = localAccountMode === 'desktop-broker' ? options.cloudKey : undefined;
    orgLibraryDir = path.join(home, 'org-library');

    if (localAccountMode === 'standalone-broker') {
      brokerLock = await acquireBrokerLock(orgLibraryDir);
      if (brokerLock) {
        const { createBrowserAccount } = await import('../services/browserAccount');
        const configuredIssuer = config.marketplace?.url;
        // Never let a staging home fall back to the production issuer.
        if (selected?.name === 'staging' && !configuredIssuer) {
          throw new Error('Staging requires marketplace.url in .po/staging/config.yaml. See config.example.yaml.');
        }
        const issuer = configuredIssuer ?? DEFAULT_CLOUD_ORIGIN;
        localCloudAccount = createBrowserAccount({
          issuer,
          onChanged: () => {
            activeBridge?.notifyChanged();
          },
          onError: (err) => {
            notice(`cloud account cleanup error: ${err instanceof Error ? err.message : String(err)}`);
          },
        });
      } else {
        localCloudNonOwner = true;
        notice('another local Po server owns the Cloud account for this home; running read-only non-owner');
      }
    }

    if (ownsHeadless) {
      const [
        { reclaimAbandonedTokenDirs, startHeadless },
        { attachOrgPluginLibraryBridge },
        { createNodeHeadlessProcessHost },
      ] = await Promise.all([
        import('../adapters/headlessProcess'),
        import('../adapters/orgPluginLibraryBridge'),
        import('./headlessProcessHost'),
      ]);
      const headlessHost = createNodeHeadlessProcessHost();
      await reclaimAbandonedTokenDirs(headlessHost, undefined, notice).catch(() =>
        notice('Headless token cleanup failed.'),
      );
      if (stopping) return;
      // The cloud key authorizes this presentation process only; agents in the headless child never see it.
      const { [CLOUD_KEY_ENV]: _cloudKey, PO_ORG_LIBRARY_IPC: _orgLibraryIpc, ...headlessEnvironment } = environment;
      const attachBroker = localAccountMode === 'standalone-broker' && Boolean(brokerLock && localCloudAccount);
      headless = await startHeadless({
        host: headlessHost,
        url: headlessUrl,
        environment: attachBroker ? { ...headlessEnvironment, PO_ORG_LIBRARY_IPC: '1' } : headlessEnvironment,
        requirePort: selected !== undefined,
        onNotice: notice,
        signal: startupAbort.signal,
        onSpawn:
          attachBroker && brokerLock && localCloudAccount
            ? (child) => {
                activeBridge = attachOrgPluginLibraryBridge(child, () => localCloudAccount, brokerLock, {
                  onNotice: notice,
                });
              }
            : undefined,
      });
      if (stopping) {
        await cleanupResources();
        return;
      }
    }

    const [{ serveWeb }, { createNodeWebServerHost }] = await Promise.all([
      import('../adapters/httpServer'),
      import('./webServerHost'),
    ]);
    server = await serveWeb({
      port: options.port,
      host: options.host,
      assetsDir: options.assetsDir,
      headlessUrl: headless?.url ?? headlessUrl,
      headlessToken: options.headlessToken ?? headless?.token,
      onNotice: notice,
      onHeadlessReady: headless?.onReady,
      getHeadlessHealth: headless?.health,
      cloudKey: effectiveCloudKey,
      accountRelay: ACCOUNT_RELAY_ENABLED,
      localAccountMode,
      localCloudAccount,
      localCloudNonOwner,
      isDesktopAuthorized: localAccountMode === 'desktop-broker' ? desktopAuthority.isAuthorized : undefined,
      webHost: createNodeWebServerHost(),
    });
    if (stopping) {
      await cleanupResources();
      return;
    }
    notice(serveSummary(version, selected?.name ?? 'stable', home, ownsHeadless, process.stderr, environment));
    notice(`serving browser assets at ${server.url}`);
  } catch (error) {
    await cleanupResources().catch((cleanupError: unknown) => {
      notice(`startup cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
    });
    if (stopping) return;
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  } finally {
    startupActive = false;
    finishStartup();
  }
}

main().catch((error: unknown) => {
  notice(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
