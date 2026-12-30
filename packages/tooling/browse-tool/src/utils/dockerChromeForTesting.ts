import type { Path } from 'effect';

import chromeForTestingConfig from '../config/chrome-for-testing.json';
import cloakBrowserConfig from '../config/cloakbrowser.json';
import { getRequestedChromeForTestingVersion } from '../services/ChromeForTestingService.js';

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];
const DEFAULT_DOCKER_IMAGE = chromeForTestingConfig.dockerImage;
const DEFAULT_DOCKER_PLATFORM = chromeForTestingConfig.dockerPlatform;
const DEFAULT_DOCKER_REPOSITORY = DEFAULT_DOCKER_IMAGE.split(':')[0] ?? DEFAULT_DOCKER_IMAGE;
const CLOAKBROWSER_DOCKER_IMAGE = cloakBrowserConfig.dockerImage;
const CLOAKBROWSER_DOCKER_REPOSITORY = CLOAKBROWSER_DOCKER_IMAGE.split(':')[0] ?? CLOAKBROWSER_DOCKER_IMAGE;
const PACKAGE_NAME = '@agimon-ai/po-browse-tool';

export interface DockerChromeForTestingBuildOptions {
  version?: string;
  image?: string;
  platform?: string;
  stdio?: 'inherit' | 'pipe' | 'ignore';
}

export interface DockerCommandResult {
  exitCode: number;
  stderr: string;
}

export interface DockerChromeForTestingHost {
  access(path: string): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  fileURLToPath(url: string): string;
  runDockerCommand(args: readonly string[], stdio: 'inherit' | 'pipe' | 'ignore'): Promise<DockerCommandResult>;
}

async function resolveWorkspaceRoot(
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: Pick<DockerChromeForTestingHost, 'access'>,
  startPath: string,
): Promise<string> {
  let current = paths.resolve(startPath);

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      if (await pathExists(host, paths.join(current, marker))) {
        return current;
      }
    }

    const parent = paths.dirname(current);
    if (parent === current) {
      return startPath;
    }
    current = parent;
  }
}

async function pathExists(host: Pick<DockerChromeForTestingHost, 'access'>, candidatePath: string): Promise<boolean> {
  return await host.access(candidatePath).then(
    () => true,
    () => false,
  );
}

function getDefaultDockerImageRepository(): string {
  return DEFAULT_DOCKER_REPOSITORY;
}

function getDefaultDockerImage(version: string): string {
  return `${getDefaultDockerImageRepository()}:${version}`;
}

async function resolvePackageRoot(
  startDir: string,
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: Pick<DockerChromeForTestingHost, 'readFile'>,
): Promise<string> {
  let current = paths.resolve(startDir);

  for (let index = 0; index < 8; index += 1) {
    const packageJsonPath = paths.join(current, 'package.json');
    try {
      const packageJson = JSON.parse(await host.readFile(packageJsonPath, 'utf8')) as { name?: string };
      if (packageJson.name === PACKAGE_NAME) {
        return current;
      }
    } catch {
      // Missing or invalid package metadata is not a match; keep walking.
    }

    const parent = paths.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return paths.resolve(startDir, '../..');
}

async function resolveDockerfilePath(
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: Pick<DockerChromeForTestingHost, 'fileURLToPath' | 'readFile'>,
): Promise<string> {
  const currentDir = paths.dirname(host.fileURLToPath(import.meta.url));
  return paths.join(await resolvePackageRoot(currentDir, paths, host), 'docker/chrome-for-testing.Dockerfile');
}

async function resolveBuildContext(
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: Pick<DockerChromeForTestingHost, 'access' | 'fileURLToPath' | 'readFile'>,
): Promise<string> {
  const currentDir = paths.dirname(host.fileURLToPath(import.meta.url));
  const packageRoot = await resolvePackageRoot(currentDir, paths, host);
  return await resolveWorkspaceRoot(paths, host, packageRoot);
}

function resolveVersionFromImage(image?: string): string | undefined {
  if (!image?.includes(':')) {
    return undefined;
  }

  const [, tag] = image.split(':', 2);
  const normalizedTag = tag?.trim();
  if (!normalizedTag || !/^\d+\.\d+\.\d+\.\d+$/.test(normalizedTag)) {
    return undefined;
  }

  return normalizedTag;
}

function normalizePlatform(platform?: string): string {
  return (platform?.trim() || DEFAULT_DOCKER_PLATFORM).toLowerCase();
}

export function resolveChromeForTestingArchivePlatform(platform?: string): string {
  const normalized = normalizePlatform(platform);

  if (normalized.includes('arm64') || normalized.includes('aarch64')) {
    return 'linux-arm64';
  }

  return 'linux64';
}

export function isManagedDockerChromeForTestingImage(image: string): boolean {
  return image.startsWith(`${getDefaultDockerImageRepository()}:`);
}

export async function dockerImageExistsLocally(
  image: string,
  host: Pick<DockerChromeForTestingHost, 'runDockerCommand'>,
): Promise<boolean> {
  const result = await host.runDockerCommand(['image', 'inspect', image], 'ignore');
  return result.exitCode === 0;
}

export async function buildDockerChromeForTestingImage(
  options: DockerChromeForTestingBuildOptions,
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: DockerChromeForTestingHost,
): Promise<{ image: string; version: string; platform: string }> {
  const version =
    options.version?.trim() || resolveVersionFromImage(options.image) || getRequestedChromeForTestingVersion();
  const image = options.image?.trim() || getDefaultDockerImage(version);
  const platform = normalizePlatform(options.platform);
  const archivePlatform = resolveChromeForTestingArchivePlatform(platform);
  const stdio = options.stdio ?? 'inherit';
  const args = [
    'buildx',
    'build',
    '--platform',
    platform,
    '--load',
    '-t',
    image,
    '--build-arg',
    `CFT_VERSION=${version}`,
    '--build-arg',
    `CFT_ARCHIVE_PLATFORM=${archivePlatform}`,
    '-f',
    await resolveDockerfilePath(paths, host),
    await resolveBuildContext(paths, host),
  ];

  const result = await host.runDockerCommand(args, stdio);
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    throw new Error(
      stderr ? `Failed to build Docker image ${image}: ${stderr}` : `Failed to build Docker image ${image}`,
    );
  }

  return { image, version, platform };
}

export async function ensureManagedDockerChromeForTestingImageAvailable(
  input: {
    image: string;
    platform?: string;
    version?: string;
  },
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: DockerChromeForTestingHost,
): Promise<boolean> {
  if (!isManagedDockerChromeForTestingImage(input.image)) {
    return false;
  }

  const exists = await dockerImageExistsLocally(input.image, host);
  if (exists) {
    return false;
  }

  await buildDockerChromeForTestingImage(
    {
      image: input.image,
      platform: input.platform,
      version: input.version,
      stdio: 'inherit',
    },
    paths,
    host,
  );
  return true;
}

export function isManagedCloakBrowserImage(image: string): boolean {
  return image.startsWith(`${CLOAKBROWSER_DOCKER_REPOSITORY}:`);
}

async function resolveCloakBrowserDockerfilePath(
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: Pick<DockerChromeForTestingHost, 'fileURLToPath' | 'readFile'>,
): Promise<string> {
  const currentDir = paths.dirname(host.fileURLToPath(import.meta.url));
  return paths.join(await resolvePackageRoot(currentDir, paths, host), 'docker/cloakbrowser.Dockerfile');
}

export async function buildDockerCloakBrowserImage(
  options: { image?: string; platform?: string; stdio?: 'inherit' | 'pipe' | 'ignore' },
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: DockerChromeForTestingHost,
): Promise<{ image: string; platform: string }> {
  const image = options.image?.trim() || CLOAKBROWSER_DOCKER_IMAGE;
  const platform = normalizePlatform(options.platform);
  const stdio = options.stdio ?? 'inherit';

  const args = [
    'buildx',
    'build',
    '--platform',
    platform,
    '--load',
    '-t',
    image,
    '-f',
    await resolveCloakBrowserDockerfilePath(paths, host),
    await resolveBuildContext(paths, host),
  ];

  const result = await host.runDockerCommand(args, stdio);
  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    throw new Error(
      stderr
        ? `Failed to build CloakBrowser Docker image ${image}: ${stderr}`
        : `Failed to build CloakBrowser Docker image ${image}`,
    );
  }

  return { image, platform };
}

export async function ensureCloakBrowserImageAvailable(
  input: { image: string; platform?: string },
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
  host: DockerChromeForTestingHost,
): Promise<boolean> {
  if (!isManagedCloakBrowserImage(input.image)) {
    return false;
  }

  const exists = await dockerImageExistsLocally(input.image, host);
  if (exists) {
    return false;
  }

  await buildDockerCloakBrowserImage(
    {
      image: input.image,
      platform: input.platform,
      stdio: 'inherit',
    },
    paths,
    host,
  );
  return true;
}
