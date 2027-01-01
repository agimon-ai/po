// @scaffold-generated
/**
 * Proxy Auth Extension Utilities
 *
 * DESIGN PATTERNS:
 * - Pure functions with no side effects (except file I/O for temp extension)
 * - Single responsibility per function
 * - Functional programming approach
 *
 * CODING STANDARDS:
 * - Export individual functions, not classes
 * - Use descriptive function names with verbs
 * - Add JSDoc comments for complex logic
 * - Keep functions small and focused
 *
 * AVOID:
 * - Stateful logic (use services for state)
 *
 * PURPOSE:
 * Chrome does not natively handle proxy authentication (username/password)
 * when using --proxy-server CLI flags. This utility generates a temporary
 * Manifest V3 Chrome extension that intercepts proxy auth challenges via
 * chrome.webRequest.onAuthRequired and supplies credentials automatically.
 */

import type { Path } from 'effect';

import { browseLog } from './logger.js';
import { writeTempDirOwner } from './tempDirCleanup.js';

/** Prefix of every generated proxy-auth extension directory. */
export const PROXY_AUTH_EXTENSION_PREFIX = 'proxy-auth-ext-';

/** Proxy configuration for browser launch */
export interface ProxyConfig {
  /** Proxy server URL, e.g. "http://proxy.example.com:8080" */
  server: string;
  /** Proxy username for authentication */
  username?: string;
  /** Proxy password for authentication */
  password?: string;
  /** Comma-separated list of hosts to bypass the proxy */
  bypass?: string;
}

export interface ProxyAuthExtensionHost {
  mkdtemp(prefix: string): Promise<string>;
  chmod(path: string, mode: number): Promise<void>;
  writeFile(path: string, data: string, options: { mode: number }): Promise<void>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  tmpdir(): string;
  pid?(): number;
}
/**
 * Generate a temporary Manifest V3 Chrome extension that handles proxy authentication.
 * Writes manifest.json + background.js to a temp directory and returns the path.
 * The extension intercepts chrome.webRequest.onAuthRequired to auto-fill credentials.
 */
export async function createProxyAuthExtension(
  username: string,
  password: string,
  paths: Pick<Path.Path, 'basename' | 'join'>,
  host: ProxyAuthExtensionHost,
): Promise<string> {
  const extDir = await host.mkdtemp(paths.join(host.tmpdir(), PROXY_AUTH_EXTENSION_PREFIX));
  try {
    await host.chmod(extDir, 0o700);
    await writeTempDirOwner(extDir, paths, host);

    const manifest = {
      manifest_version: 3,
      name: 'Proxy Auth Helper',
      version: '1.0.0',
      permissions: ['webRequest', 'webRequestAuthProvider'],
      host_permissions: ['<all_urls>'],
      background: {
        service_worker: 'background.js',
      },
    };

    const credentials = JSON.stringify({ username, password }).replace(
      /["\\<>\u2028\u2029]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
    );

    const backgroundScript = [
      'chrome.webRequest.onAuthRequired.addListener(',
      `  () => ({ authCredentials: JSON.parse("${credentials}") }),`,
      '  { urls: ["<all_urls>"] },',
      '  ["blocking"]',
      ');',
      '',
    ].join('\n');

    await host.writeFile(paths.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await host.writeFile(paths.join(extDir, 'background.js'), backgroundScript, { mode: 0o600 });

    return extDir;
  } catch (error) {
    await removeProxyAuthExtension(extDir, paths, host);
    throw error;
  }
}

/**
 * Remove a directory created by {@link createProxyAuthExtension}.
 *
 * Chrome reads the extension for the browser's whole lifetime, so this must run
 * at browser close rather than right after launch. Only paths matching the
 * generated prefix are touched.
 */
export async function removeProxyAuthExtension(
  extensionDir: string | undefined,
  paths: Pick<Path.Path, 'basename'>,
  host: Pick<ProxyAuthExtensionHost, 'rm'>,
): Promise<void> {
  if (!extensionDir || !paths.basename(extensionDir).startsWith(PROXY_AUTH_EXTENSION_PREFIX)) {
    return;
  }

  try {
    await host.rm(extensionDir, { recursive: true, force: true });
  } catch (error) {
    // Do not log the credential directory or its contents. Startup retries cleanup.
    browseLog.warn(
      'Proxy authentication extension cleanup failed:',
      (error as { readonly code?: string })?.code ?? 'unknown',
    );
  }
}

/**
 * Build Chrome CLI args for proxy configuration.
 * Returns an array of args to append to the Chrome launch command.
 */
export function buildProxyArgs(proxy: ProxyConfig): string[] {
  const args: string[] = [`--proxy-server=${proxy.server}`];

  if (proxy.bypass) {
    args.push(`--proxy-bypass-list=${proxy.bypass}`);
  }

  return args;
}
