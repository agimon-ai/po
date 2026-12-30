/**
 * Turning a tunnel configuration into a command line, and cloudflared's output
 * back into a public origin.
 *
 * The parsing half only exists for quick tunnels. A named tunnel is configured
 * with its hostname, so nothing has to be scraped and the origin is known
 * before the process starts. That difference is the strongest practical
 * argument for named mode: the banner cloudflared prints is an undocumented
 * detail of its logging, and a release that reformats it breaks quick mode
 * until the readiness deadline fires.
 */

import type { TunnelConfig, TunnelFailure } from '../../types/remoteContract';

/**
 * A trycloudflare hostname, and nothing that merely ends near one.
 *
 * The trailing lookahead is the whole point. Without it,
 * `https://evil.trycloudflare.com.attacker.tld` printed by a confused or
 * hostile process would match, and the extracted value becomes the origin the
 * guard then trusts for every subsequent request.
 */
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.trycloudflare\.com(?![a-z0-9.-])/iu;

/** Cloudflare reports a connection registered; readiness waits for this as well as a URL. */
const CONNECTION_READY = /registered tunnel connection|connection .* registered/iu;

export function tunnelTarget(port: number): string {
  return `http://127.0.0.1:${String(port)}`;
}

/**
 * The cloudflared argument vector.
 *
 * `--url` is a flag on the `tunnel` command rather than on `run`, so it comes
 * before the subcommand in both shapes. `--token-file` belongs to `run`.
 *
 * Flag placement here follows cloudflared's documented usage and local help.
 */
export function tunnelArgs(config: TunnelConfig, port: number, tokenFile?: string): string[] {
  const args = ['tunnel', '--no-autoupdate'];
  if (config.kind === 'named' && config.configFile !== undefined) args.push('--config', config.configFile);
  args.push('--url', tunnelTarget(port));
  if (config.kind !== 'named') return args;
  args.push('run');
  if (tokenFile !== undefined && tokenFile !== '') args.push('--token-file', tokenFile);
  if (config.name !== undefined) args.push(config.name);
  return args;
}

/**
 * Expands a leading `~` in the named tunnel's file paths. cloudflared and fs
 * take paths literally, while the settings UI suggests `~/.cloudflared/...`.
 */
export function expandTunnelPaths(config: TunnelConfig, homeDirectory: string): TunnelConfig {
  if (config.kind !== 'named') return config;
  const expand = (file: string | undefined) =>
    file === '~' || file?.startsWith('~/') ? `${homeDirectory}${file.slice(1)}` : file;
  const configFile = expand(config.configFile);
  const tokenFile = expand(config.tokenFile);
  return {
    ...config,
    ...(configFile === undefined ? {} : { configFile }),
    ...(tokenFile === undefined ? {} : { tokenFile }),
  };
}

/**
 * A named tunnel given only a hostname. Po then owns a tunnel named after the
 * hostname, so the default needs no cloudflared config and never borrows the
 * tunnel in ~/.cloudflared/config.yml.
 */
export function ownsNamedTunnel(config: TunnelConfig): config is Extract<TunnelConfig, { kind: 'named' }> {
  return (
    config.kind === 'named' &&
    config.name === undefined &&
    config.configFile === undefined &&
    config.tokenFile === undefined
  );
}

/** The public origin a quick tunnel announced, or undefined if this output does not carry one. */
export function extractTunnelUrl(text: string): string | undefined {
  return QUICK_TUNNEL_URL.exec(text)?.[0].toLowerCase();
}

export function mentionsRegisteredConnection(text: string): boolean {
  return CONNECTION_READY.test(text);
}

/** A tailcat address is a dial secret: anyone holding it may knock, so it never reaches a log, notice or view. */
const TAILCAT_ADDRESS = /tc[A-Za-z0-9_-]{20,}/gu;
const TAILCAT_KEY = /^nodekey:[0-9a-f]{64}$/u;

export function redactTailcat(text: string): string {
  return text.replace(TAILCAT_ADDRESS, 'tc[redacted]');
}

/**
 * The tailcat argument vector: one served port, mapped to Po's loopback gateway and nothing else.
 *
 * No service name (all, ssh, exec, files, exit-node) and no Unix socket can be produced, and the
 * allowlist is never empty: tailcat reads an empty `--allow` as "allow everyone".
 */
export function tailcatArgs(port: number, allow: readonly string[], keyFile: string): string[] {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('Tailcat needs a loopback port.');
  for (const key of allow) if (!TAILCAT_KEY.test(key)) throw new Error('Tailcat allows only nodekey: client keys.');
  return [
    '--json',
    `--key=${keyFile}`,
    'serve',
    `--allow=${allow.length === 0 ? 'none' : allow.join(',')}`,
    `80:127.0.0.1:${String(port)}`,
  ];
}

/** The address `tailcat --json serve` printed on stdout, or undefined if this output does not carry one. */
export function extractTailcatAddress(text: string): string | undefined {
  for (const line of text.split('\n')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (!(error instanceof SyntaxError))
        throw error instanceof Error ? error : new Error('Could not parse Tailcat output', { cause: error });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || !('listenAddr' in parsed)) continue;
    const address = parsed.listenAddr;
    if (typeof address === 'string' && new RegExp(`^${TAILCAT_ADDRESS.source}$`, 'u').test(address)) return address;
  }
  return undefined;
}

/** Operator-facing copy for a failure, with the cause appended by the caller. */
export function describeTunnelFailure(
  failure: TunnelFailure,
  binary: 'cloudflared' | 'tailcat' = 'cloudflared',
): string {
  switch (failure) {
    case 'not_installed':
      return binary === 'tailcat'
        ? 'tailcat is not bundled with this install. Set PO_TAILCAT to its path.'
        : 'cloudflared is not installed. Install it (brew install cloudflared) or set PO_CLOUDFLARED.';
    case 'spawn_failed':
      return `${binary} could not be started.`;
    case 'timeout':
      return binary === 'tailcat'
        ? 'tailcat did not report its address in time.'
        : 'cloudflared did not report a public URL in time.';
    case 'self_test_failed':
      return 'The tunnel came up unguarded and was closed immediately.';
    case 'exited':
      return `${binary} stopped on its own.`;
  }
}
