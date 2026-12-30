// sync: launchers pin the checkout environment before any configuration or runtime import, so this stays synchronous.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PO_LOG_LEVELS, parsePoLogLevel, type PoLogLevel } from '@agimon-ai/po-contract/observability';

const CLI_PACKAGE = '@agimon-ai/po-cli';
const WEB_PACKAGE = '@agimon-ai/po-web';
const PACKAGE_PATTERNS = ['packages/*/*/package.json', 'layers/*/*/package.json'];
const ENVIRONMENT_FLAG = '--environment';
const LOG_LEVEL_FLAG = '--log-level';
export const NAMED_ENVIRONMENT_PORTS = {
  dev: { port: 7633, headlessPort: 7634 },
  test: { port: 7733, headlessPort: 7734 },
  staging: { port: 7833, headlessPort: 7834 },
  local: { port: 7933, headlessPort: 7934 },
} as const;

type EnvironmentName = keyof typeof NAMED_ENVIRONMENT_PORTS;
const PACKAGED_TEST_NAME = 'test';
const SEEDED_AGENT_FILES = ['auth.json', 'models.json'];
type Environment = Readonly<Record<string, string | undefined>>;

export interface RuntimeEnvironment {
  name: EnvironmentName;
  home: string;
  checkoutRoot?: string;
  env: Record<string, string>;
}

function validateName(name: string): asserts name is EnvironmentName {
  if (!Object.hasOwn(NAMED_ENVIRONMENT_PORTS, name)) {
    throw new Error(`Invalid Po environment name: ${JSON.stringify(name)}. Choose dev, test, staging, or local.`);
  }
}

function manifestName(directory: string): string | undefined {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')) as { name?: unknown };
    return typeof manifest.name === 'string' ? manifest.name : undefined;
  } catch {
    return undefined; // An absent or malformed manifest cannot identify a checkout package.
  }
}

/** Resolve existing ancestors too, so a not-yet-created environment home cannot hide a symlink escape. */
function canonicalPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(canonicalPath(parent), path.basename(absolute));
  }
}

function contained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Find a real Po source checkout, not an arbitrary consumer with workspace folders. */
export function discoverPoCheckout(start: string): string | undefined {
  let directory = canonicalPath(start);
  while (true) {
    if (
      fs.existsSync(path.join(directory, 'pnpm-workspace.yaml')) &&
      manifestName(path.join(directory, 'packages/cli/po-cli')) === CLI_PACKAGE
    )
      return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

function checkoutPackages(checkoutRoot: string): Record<string, string> {
  const packages: Record<string, string> = {};
  for (const manifest of fs.globSync(PACKAGE_PATTERNS, { cwd: checkoutRoot }).sort()) {
    const directory = fs.realpathSync(path.dirname(path.join(checkoutRoot, manifest)));
    if (!contained(checkoutRoot, directory))
      throw new Error(`Po checkout package escapes ${checkoutRoot}: ${manifest}`);
    const name = manifestName(directory);
    if (name) packages[name] = directory;
  }
  return packages;
}

function homeEnvironment(name: EnvironmentName, poHome: string, homeDirectory: string): Record<string, string> {
  const stableHome = canonicalPath(path.join(homeDirectory, '.po'));
  const agent = path.join(poHome, 'agent');
  for (const directory of [poHome, agent]) {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (canonicalPath(directory) !== directory || (stat && !stat.isDirectory())) {
      throw new Error(`Po environment home and agent must be directories without symlinks: ${directory}`);
    }
  }
  // A Po-managed worktree lives under ~/.po/git/worktrees; its own .po/<name> holds none of the stable state.
  const managedWorktrees = path.join(stableHome, 'git', 'worktrees');
  if (poHome === stableHome || (contained(stableHome, poHome) && !contained(managedWorktrees, poHome))) {
    throw new Error('A named Po environment must not use the stable Po home.');
  }
  for (const file of SEEDED_AGENT_FILES) {
    const target = path.join(agent, file);
    try {
      if (fs.lstatSync(target).isSymbolicLink() || !contained(canonicalPath(agent), canonicalPath(target))) {
        throw new Error(`Po environment credentials must be private files inside the agent directory: ${target}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A missing credential is safe to seed with an exclusive copy below.
    }
  }
  return { PO_ENVIRONMENT: name, PO_HOME: poHome, PI_CODING_AGENT_DIR: agent };
}

function checkoutEnvironment(checkoutRoot: string, name: EnvironmentName, homeDirectory: string): RuntimeEnvironment {
  const packages = checkoutPackages(checkoutRoot);
  if (!packages[CLI_PACKAGE] || !packages[WEB_PACKAGE]) {
    throw new Error('Po environment checkout must contain the Po CLI and po-web packages.');
  }
  const poRoot = path.join(checkoutRoot, '.po');
  if (fs.lstatSync(poRoot, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Po environment root must not be a symlink: ${poRoot}`);
  }
  const home = path.join(poRoot, name);
  const env = {
    ...homeEnvironment(name, home, homeDirectory),
    PO_CHECKOUT_ROOT: checkoutRoot,
    PO_CHECKOUT_PACKAGES: JSON.stringify(packages),
    PO_WEB_PACKAGE_ROOT: packages[WEB_PACKAGE],
    PO_SERVER_COMMAND: path.join(packages[CLI_PACKAGE], 'dist/bin/serve.mjs'),
  };
  return { name, home, checkoutRoot, env };
}

/** The signed Po Test app chooses its home independently of checkout discovery. */
export function packagedTestEnvironment(homeDirectory: string): RuntimeEnvironment {
  const home = path.join(canonicalPath(homeDirectory), '.po-test');
  const env = { ...homeEnvironment(PACKAGED_TEST_NAME, home, homeDirectory), PO_DISTRIBUTION: 'desktop' };
  return { name: PACKAGED_TEST_NAME, home, env };
}

/** Validate inherited pins before forwarding them. An incomplete environment fails closed. */
export function getValidatedRuntimeEnvironment(
  environment: Environment,
  homeDirectory = environment.HOME ?? os.homedir(),
): RuntimeEnvironment | undefined {
  const name = environment.PO_ENVIRONMENT;
  const root = environment.PO_CHECKOUT_ROOT;
  const map = environment.PO_CHECKOUT_PACKAGES;
  if (name === undefined && root === undefined && map === undefined) return undefined;
  if (name === undefined) throw new Error('Missing PO_ENVIRONMENT for inherited checkout pins.');
  validateName(name);
  let context: RuntimeEnvironment;
  if (
    root === undefined &&
    map === undefined &&
    name === PACKAGED_TEST_NAME &&
    environment.PO_DISTRIBUTION === 'desktop'
  ) {
    context = packagedTestEnvironment(homeDirectory);
  } else {
    if (!root || !path.isAbsolute(root) || canonicalPath(root) !== root || discoverPoCheckout(root) !== root) {
      throw new Error('Invalid PO_CHECKOUT_ROOT. Run po --environment <name> from a Po checkout.');
    }
    context = checkoutEnvironment(root, name, homeDirectory);
  }
  for (const [key, value] of Object.entries(context.env)) {
    if (key === 'PO_CHECKOUT_PACKAGES') {
      let packages: unknown;
      try {
        packages = JSON.parse(environment[key] ?? '');
      } catch {
        throw new Error('Invalid PO_CHECKOUT_PACKAGES. Run po --environment <name> to initialize checkout packages.');
      }
      const entries =
        typeof packages === 'object' && packages !== null && !Array.isArray(packages) ? Object.entries(packages) : [];
      const expectedPackages = JSON.parse(value) as Record<string, string>;
      if (
        entries.length !== Object.keys(expectedPackages).length ||
        entries.some(([name, directory]) => expectedPackages[name] !== directory)
      ) {
        throw new Error('Invalid PO_CHECKOUT_PACKAGES: package map must match the pinned Po checkout.');
      }
    } else if (environment[key] !== value) {
      throw new Error(
        `Invalid ${key}: expected ${value}. Run po --environment <name> to initialize a checkout environment.`,
      );
    }
  }
  return context;
}

/** Initialize the selected checkout environment before configuration or runtime imports. */
export function initializeRuntimeEnvironment(
  entryUrl: string,
  options: { argv?: string[]; env: NodeJS.ProcessEnv; cwd?: string; homeDir?: string },
): RuntimeEnvironment | undefined {
  const argv = options.argv ?? process.argv;
  const environment = options.env;
  const homeDirectory = options.homeDir ?? environment.HOME ?? os.homedir();
  const end = argv.indexOf('--', 2);
  const consumed: number[] = [];
  let name: EnvironmentName | undefined;
  let logLevel: PoLogLevel | undefined;
  for (let i = 2; i < (end === -1 ? argv.length : end); i++) {
    const arg = argv[i]!;
    if (arg === '--test') throw new Error('--test was removed. Use --environment test instead.');
    if (arg === ENVIRONMENT_FLAG || arg.startsWith(`${ENVIRONMENT_FLAG}=`)) {
      consumed.push(i);
      const value = arg === ENVIRONMENT_FLAG ? argv[++i] : arg.slice(ENVIRONMENT_FLAG.length + 1);
      if (value === undefined || value.startsWith('--')) throw new Error('--environment needs a name.');
      if (arg === ENVIRONMENT_FLAG) consumed.push(i);
      validateName(value);
      if (name !== undefined && name !== value) throw new Error('Conflicting --environment values.');
      name = value;
      continue;
    }
    if (arg === LOG_LEVEL_FLAG || arg.startsWith(`${LOG_LEVEL_FLAG}=`)) {
      consumed.push(i);
      const value = arg === LOG_LEVEL_FLAG ? argv[++i] : arg.slice(LOG_LEVEL_FLAG.length + 1);
      if (value === undefined || value.startsWith('--')) throw new Error('--log-level needs a level.');
      if (arg === LOG_LEVEL_FLAG) consumed.push(i);
      const parsed = parsePoLogLevel(value);
      if (parsed === undefined) {
        throw new Error(
          `Invalid --log-level value: ${JSON.stringify(value)}. Expected one of ${PO_LOG_LEVELS.join(', ')}.`,
        );
      }
      if (logLevel !== undefined && logLevel !== parsed) throw new Error('Conflicting --log-level values.');
      logLevel = parsed;
    }
  }
  if (logLevel !== undefined) environment.PO_LOG_LEVEL = logLevel;
  if (name === undefined) {
    for (const index of consumed.reverse()) argv.splice(index, 1);
    return getValidatedRuntimeEnvironment(environment, homeDirectory);
  }
  const checkoutRoot =
    discoverPoCheckout(options.cwd ?? process.cwd()) ?? discoverPoCheckout(path.dirname(fileURLToPath(entryUrl)));
  if (!checkoutRoot) {
    throw new Error(
      'po --environment requires a Po source checkout. Run it from the checkout or execute its built CLI.',
    );
  }
  const context = checkoutEnvironment(checkoutRoot, name, homeDirectory);
  let previous: RuntimeEnvironment | undefined;
  try {
    previous = getValidatedRuntimeEnvironment(environment, homeDirectory);
  } catch {
    // An explicit selection replaces stale inherited pins instead of trusting their harness state.
    previous = undefined;
  }
  Object.assign(environment, context.env);
  if (previous?.home !== context.home) environment.PO_ENVIRONMENT_RESET_HARNESS = '1';
  for (const index of consumed.reverse()) argv.splice(index, 1);
  try {
    const agent = context.env.PI_CODING_AGENT_DIR!;
    const stableHome = canonicalPath(path.join(homeDirectory, '.po'));
    fs.mkdirSync(agent, { recursive: true, mode: 0o700 });
    fs.chmodSync(agent, 0o700);
    for (const file of SEEDED_AGENT_FILES) {
      const target = path.join(agent, file);
      const source = path.join(stableHome, 'agent', file);
      if (fs.existsSync(target) || !fs.existsSync(source)) continue;
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, 0o600);
    }
  } catch (error) {
    process.stderr.write(
      `[po] Could not copy the stable login into ${context.home}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  return context;
}
