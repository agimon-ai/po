import type { Path } from 'effect';

import type { BwrapLaunch, SystemProfileInput } from './type';

const SYSTEM_READ_PATHS = [
  '/usr/bin',
  '/usr/lib',
  '/usr/libexec',
  '/usr/share',
  '/usr/include',
  '/usr/sbin',
  '/bin',
  '/sbin',
  '/System',
  '/private/etc',
  '/private/var/db/timezone',
];
/** Package manager prefixes, without their `var` and `etc` trees, which hold service data and credentials. */
const PREFIX_READ_PATHS = ['/usr/local', '/opt/homebrew'].flatMap((prefix) =>
  ['bin', 'lib', 'Cellar', 'opt', 'share'].map((child) => `${prefix}/${child}`),
);
const DEVICES = ['/dev/null', '/dev/urandom', '/dev/random', '/dev/zero'];
const MACH_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.notification_center',
  'com.apple.logd',
  'com.apple.system.logger',
  'com.apple.SystemConfiguration.configd',
];
const DNS_SOCKET = '/private/var/run/mDNSResponder';
/** Host credentials no sandbox reads, even if a later allow would cover them. */
const HOME_SECRETS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gh',
  '.docker',
  '.kube',
  '.netrc',
  '.git-credentials',
  'Library/Keychains',
];
const DOCKER_SOCKETS = ['/var/run/docker.sock', '/private/var/run/docker.sock'];

const quote = (value: string) => `"${value}"`;
const subpath = (value: string) => `(subpath ${quote(value)})`;
const literal = (value: string) => `(literal ${quote(value)})`;

/** Every ancestor of `target`, root first, without `target` itself. */
function ancestors(path: Path.Path, target: string): string[] {
  const found: string[] = [];
  let current = path.dirname(target);
  while (true) {
    found.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) return found;
    current = parent;
  }
}

/**
 * A deny-by-default Seatbelt profile for a contained Po server. SBPL applies the last matching rule, so the final
 * deny block wins over the broader allows before it, and the own token file is allowed again after its folder is
 * denied.
 */
export function seatbeltProfile(path: Path.Path, input: SystemProfileInput): string {
  const tmp = path.join(input.sandboxDir, 'tmp');
  const nodePrefix = path.dirname(path.dirname(input.nodePath));
  const writable = [
    input.root,
    input.sandboxDir,
    input.shelf,
    ...(input.socketDir === undefined ? [] : [input.socketDir]),
    ...(input.extraWritable ?? []),
  ];
  const metadata = [
    ...new Set(
      [...writable, input.tokenFile, input.nodePath, input.installRoot, nodePrefix].flatMap((target) =>
        ancestors(path, target),
      ),
    ),
  ];
  const unixSockets = [...(input.socketDir === undefined ? [] : [input.socketDir]), tmp];
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    '(allow process-exec)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow file-read* ${[...SYSTEM_READ_PATHS, ...PREFIX_READ_PATHS].map(subpath).join(' ')})`,
    `(allow file-read* ${subpath('/Library')})`,
    `(allow file-read* ${DEVICES.map(literal).join(' ')})`,
    `(allow file-write* ${literal('/dev/null')})`,
    `(allow file-read* ${subpath(nodePrefix)} ${subpath(input.installRoot)})`,
    `(allow file-read-metadata ${metadata.map(literal).join(' ')})`,
    // Node aborts at startup unless it may list `/` itself (real sandbox-exec, Node 24); that exposes only top-level names.
    `(allow file-read* ${literal('/')})`,
    `(allow file-read* file-write* ${writable.map(subpath).join(' ')})`,
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    `(deny network-bind (local ip "localhost:${String(input.hubPort)}"))`,
    '(allow network-outbound (remote ip))',
    '(deny network-outbound (remote unix-socket))',
    `(allow network-outbound (remote unix-socket ${unixSockets.map(subpath).join(' ')}))`,
    `(allow network-outbound (remote unix-socket ${literal(DNS_SOCKET)}))`,
    `(allow network-bind (local unix-socket ${unixSockets.map(subpath).join(' ')}))`,
    `(allow mach-lookup ${MACH_SERVICES.map((name) => `(global-name ${quote(name)})`).join(' ')})`,
    // Final deny block: credentials, other sandboxes' tokens, Pi secrets, container engines and the seed copies.
    `(deny file-read* file-write* ${HOME_SECRETS.map((name) => subpath(path.join(input.homeDirectory, name))).join(' ')})`,
    `(deny file-read* file-write* ${subpath('/Library/Keychains')})`,
    `(deny file-read* file-write* ${subpath(path.join(input.poHome, 'sandbox-tokens'))})`,
    `(deny file-read* file-write* ${literal(path.join(input.agentDir, 'auth.json'))} ${literal(path.join(input.agentDir, 'models.json'))})`,
    `(deny file-read* file-write* network-outbound ${DOCKER_SOCKETS.map(literal).join(' ')})`,
    ...(input.seedFiles.length === 0
      ? []
      : [`(deny file-write* ${input.seedFiles.map((name) => literal(path.join(input.sandboxDir, name))).join(' ')})`]),
    `(allow file-read* ${literal(input.tokenFile)})`,
  ];
  return `${lines.join('\n')}\n`;
}

const ETC_FILES = ['resolv.conf', 'hosts', 'nsswitch.conf', 'passwd', 'group', 'ssl', 'ca-certificates'];
const OPTIONAL_SYSTEM_DIRS = ['/bin', '/sbin', '/lib', '/lib64'];

/**
 * bwrap argv for a contained Po server: new PID, IPC, UTS and cgroup namespaces with no capabilities and an empty
 * environment, a read-only system, and only the workspace, `P` and the shelf writable. `/run`, `/var/run` and the
 * user runtime directory are never bound, so no host socket is reachable. Killing the bwrap leader kills the whole
 * PID namespace, so it omits `--die-with-parent` and `--new-session`.
 */
// ponytail: no Landlock or seccomp filter in v1; add --seccomp <fd> or a Landlock helper when bwrap is unavailable.
export function bwrapArgs(path: Path.Path, input: SystemProfileInput, launch: BwrapLaunch): string[] {
  const env = Object.entries(launch.env).flatMap(([key, value]) => ['--setenv', key, value]);
  return [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--cap-drop',
    'ALL',
    '--clearenv',
    ...env,
    '--ro-bind',
    '/usr',
    '/usr',
    ...OPTIONAL_SYSTEM_DIRS.flatMap((dir) => ['--ro-bind-try', dir, dir]),
    ...ETC_FILES.flatMap((name) => ['--ro-bind-try', `/etc/${name}`, `/etc/${name}`]),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    input.homeDirectory,
    '--ro-bind',
    input.installRoot,
    input.installRoot,
    '--ro-bind',
    path.dirname(input.nodePath),
    path.dirname(input.nodePath),
    '--bind',
    input.root,
    input.root,
    '--bind',
    input.sandboxDir,
    input.sandboxDir,
    '--bind',
    input.shelf,
    input.shelf,
    ...(input.extraWritable ?? []).flatMap((dir) => ['--bind', dir, dir]),
    '--ro-bind',
    input.tokenFile,
    input.tokenFile,
    ...input.seedFiles.flatMap((name) => {
      const seed = path.join(input.sandboxDir, name);
      return ['--ro-bind', seed, seed];
    }),
    '--chdir',
    input.root,
    '--',
    launch.command,
    ...launch.args,
  ];
}
