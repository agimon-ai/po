/**
 * Filesystem path helpers for style-system configuration.
 */

import { requireStyleSystemHost, type StyleSystemHost } from '../services/host';
import { log } from '../utils/log';
import { TemplatesManagerService } from '../utils/TemplatesManagerService';
import { type ColorSchemePreference, SUPPORTED_COLOR_SCHEMES } from './types';

const UTF8_ENCODING = 'utf-8';
const EXPO_APP_CONFIG_FILE = 'app.json';

/**
 * Resolve a configured `themePath` to an absolute filesystem path.
 *
 * Canonical config uses workspace-root relative paths (for example
 * packages/frontend/web-theme/dist/agiflow-theme.css). The app-relative candidate
 * is kept as a compatibility fallback, mainly for user supplied `--theme-path`
 * values, and warns when it is the one that resolves.
 */
export async function resolveStyleSystemThemePath(input: {
  appPath?: string | null;
  themePath: string;
  workspaceRoot?: string;
  host?: StyleSystemHost;
}): Promise<string> {
  const host = requireStyleSystemHost(input.host, 'resolveStyleSystemThemePath');
  const { fs, path } = host;
  const hostRoot = input.workspaceRoot ?? (await TemplatesManagerService.getWorkspaceRoot(undefined, host));
  const resolvedAppPath = input.appPath
    ? path.isAbsolute(input.appPath)
      ? path.normalize(input.appPath)
      : path.join(hostRoot, input.appPath)
    : hostRoot;
  const monorepoRoot =
    input.workspaceRoot ??
    (input.appPath ? await TemplatesManagerService.getWorkspaceRoot(resolvedAppPath, host) : hostRoot);

  const workspaceCandidate = path.join(monorepoRoot, input.themePath);
  const candidates = path.isAbsolute(input.themePath)
    ? [input.themePath]
    : [workspaceCandidate, path.resolve(resolvedAppPath, input.themePath)];
  const uniqueCandidates = [...new Set(candidates)];

  for (const candidate of uniqueCandidates) {
    try {
      await fs.access(candidate);
      if (candidate !== workspaceCandidate && !path.isAbsolute(input.themePath)) {
        log.warn(
          `[Config] themePath "${input.themePath}" resolved app-relative to "${candidate}". ` +
            'Prefer a workspace-root relative path.',
        );
      }
      return candidate;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        log.warn(`[Config] Could not access theme file "${candidate}": ${String(error)}`);
      }
      // Try the next supported resolution style.
    }
  }

  throw new Error(
    `Theme file not found or not readable. Tried: ${uniqueCandidates.map((candidate) => `"${candidate}"`).join(', ')}`,
  );
}

/**
 * Read the Expo `userInterfaceStyle` as a last-resort color scheme.
 *
 * Only consulted for native projects whose config leaves `colorScheme` unset, so
 * that an explicit value anywhere in the config chain always wins.
 */
export async function readExpoColorScheme(
  appPath: string,
  host?: StyleSystemHost,
): Promise<ColorSchemePreference | undefined> {
  const { fs, path } = requireStyleSystemHost(host, 'readExpoColorScheme');
  const appConfigPath = path.join(appPath, EXPO_APP_CONFIG_FILE);

  try {
    const content = await fs.readFile(appConfigPath, UTF8_ENCODING);
    const appConfig = JSON.parse(content) as { expo?: { userInterfaceStyle?: unknown } };
    const colorScheme = appConfig.expo?.userInterfaceStyle;
    if (typeof colorScheme === 'string' && SUPPORTED_COLOR_SCHEMES.includes(colorScheme as ColorSchemePreference)) {
      return colorScheme as ColorSchemePreference;
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      log.warn(`[Config] Could not read Expo color scheme from ${appConfigPath}: ${String(error)}`);
    }
  }

  return undefined;
}
