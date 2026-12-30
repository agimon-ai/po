import { PO_PACKAGE_NAME } from '../../schemas/poPackage';
import { isRecord, type JsonObject } from '../json';

const PI_CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
export const PO_HOME_ENV = 'PO_HOME';
export const PO_HOME_DIRECTORY = '.po';
export const AGENT_DIRECTORY = 'agent';
const RUNTIME_DIRECTORY = 'runtime';
const SETTINGS_FILE = 'settings.json';
export const AUTH_FILE = 'auth.json';
export const MODELS_FILE = 'models.json';
const THEMES_DIRECTORY = 'themes';
const EXTENSIONS_KEY = 'extensions';
const THEMES_KEY = 'themes';
const THEME_KEY = 'theme';
const QUIET_STARTUP_KEY = 'quietStartup';
const PO_THEME_NAME = 'po-dark';
export const PO_THEME_FILE = `${PO_THEME_NAME}.json`;
const AGIMON_SCOPE_PREFIX = '@agimon-ai/';
const NPM_SOURCE_PREFIX = 'npm:';
const HOME_ALIAS = '~';
const HOME_ALIAS_PREFIX = '~/';
export const PO_EXTENSION = PO_PACKAGE_NAME;
export const AMBIENT_EXTENSION_FILTER = '!extensions/**';
export const DISABLED_PI_BUILTINS: readonly string[] = ['-builtin:mcp', '-builtin:codemode', '-builtin:tool-search'];
export const PO_DISPATCHER_MARKER = 1;

export interface PiSettingsUpdate {
  /** Absolute path to the synchronized user theme file. */
  themePath: string;
  themeName: string;
}

function normalizeSlashes(value: string): string {
  return value.replaceAll('\\', '/');
}

function joinPosix(...parts: string[]): string {
  const joined = parts.filter((p) => p.length > 0).join('/');
  return joined.replace(/\/+/gu, '/');
}

function resolveSimple(base: string, target: string): string {
  const isAbs = target.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(target);
  const combined = isAbs ? target : joinPosix(base, target);
  const drive = /^[A-Za-z]:/u.exec(combined)?.[0] ?? '';
  const rest = drive ? combined.slice(drive.length) : combined;
  const leadingSlash = rest.startsWith('/');
  const segments = normalizeSlashes(rest).split('/');
  const out: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0 && out.at(-1) !== '..') out.pop();
      else if (!leadingSlash) out.push('..');
    } else {
      out.push(seg);
    }
  }
  return `${drive}${leadingSlash ? '/' : ''}${out.join('/')}` || (leadingSlash ? '/' : '.');
}

function resolveConfiguredDirectory(configured: string, homeDirectory: string): string {
  if (configured === HOME_ALIAS) return homeDirectory;
  if (configured.startsWith(HOME_ALIAS_PREFIX))
    return resolveSimple(homeDirectory, configured.slice(HOME_ALIAS_PREFIX.length));
  return configured;
}

export function poHomeDirectoryPure(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): string {
  const configured = environment[PO_HOME_ENV]?.trim();
  if (configured) return resolveConfiguredDirectory(configured, homeDirectory);
  return joinPosix(homeDirectory, PO_HOME_DIRECTORY);
}

export function poRuntimeDirectoryPure(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): string {
  return joinPosix(poHomeDirectoryPure(homeDirectory, environment), RUNTIME_DIRECTORY);
}

export function isPoHomeMarkerPure(
  marker: string,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): boolean {
  const normalizedMarker = resolveSimple('/', marker);
  const home = resolveSimple('/', poHomeDirectoryPure(homeDirectory, environment));
  return normalizedMarker === home;
}

export function piAgentDirectoryPure(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>> = {},
): string {
  const configured = environment[PI_CODING_AGENT_DIR_ENV]?.trim();
  if (configured) return resolveConfiguredDirectory(configured, homeDirectory);
  return joinPosix(poHomeDirectoryPure(homeDirectory, environment), AGENT_DIRECTORY);
}

export function piSettingsPath(agentDirectory: string): string {
  return joinPosix(agentDirectory, SETTINGS_FILE);
}

export function piThemeDirectory(agentDirectory: string): string {
  return joinPosix(agentDirectory, THEMES_DIRECTORY);
}

export function poDispatcherPath(agentDirectory: string): string {
  return joinPosix(agentDirectory, ...PO_PACKAGE_NAME.split('/'));
}

export function poThemePath(agentDirectory: string): string {
  return joinPosix(piThemeDirectory(agentDirectory), PO_THEME_FILE);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function settingsRelativePath(agentDirectory: string, target: string): string {
  const from = resolveSimple('/', agentDirectory).split('/').filter(Boolean);
  const to = resolveSimple('/', target).split('/').filter(Boolean);
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i += 1;
  const up = Array.from({ length: from.length - i }, () => '..');
  const relative = [...up, ...to.slice(i)].join('/');
  if (relative.startsWith('..') || relative.startsWith('/')) return target;
  return relative;
}

function isManagedExtension(value: string): boolean {
  const normalized = value.replaceAll('\\', '/');
  return (
    normalized === PO_EXTENSION || normalized === AMBIENT_EXTENSION_FILTER || DISABLED_PI_BUILTINS.includes(normalized)
  );
}

function isLegacyPoTheme(value: string, themeName: string): boolean {
  const normalized = value.replaceAll('\\', '/');
  return normalized.endsWith(`/po/${themeName}.json`) || normalized === `po/${themeName}.json`;
}

/** Produces the user settings content for an update, without writing it. */
export function mergePiSettings(current: JsonObject, agentDirectory: string, update: PiSettingsUpdate): JsonObject {
  const theme = settingsRelativePath(agentDirectory, update.themePath);
  const extensions = [
    PO_EXTENSION,
    AMBIENT_EXTENSION_FILTER,
    ...DISABLED_PI_BUILTINS,
    ...stringList(current[EXTENSIONS_KEY]).filter((value) => !isManagedExtension(value)),
  ];
  const themes = [
    theme,
    ...stringList(current[THEMES_KEY]).filter((value) => value !== theme && !isLegacyPoTheme(value, update.themeName)),
  ];
  return {
    ...current,
    [QUIET_STARTUP_KEY]: true,
    [EXTENSIONS_KEY]: extensions,
    [THEMES_KEY]: themes,
    [THEME_KEY]: typeof current[THEME_KEY] === 'string' ? current[THEME_KEY] : update.themeName,
  };
}

/** Settings content as a JSON object; non-object JSON counts as empty. */
export function normalizePiSettings(settings: unknown): JsonObject {
  return isRecord(settings) ? settings : {};
}

export function serializePiSettings(settings: JsonObject): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

export function isPoDispatcherManifest(content: string): boolean {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return parsed.poDispatcher === PO_DISPATCHER_MARKER;
  } catch {
    return false;
  }
}

function isOtherAgimonDistribution(value: string): boolean {
  const normalized = value.startsWith(NPM_SOURCE_PREFIX) ? value.slice(NPM_SOURCE_PREFIX.length) : value;
  return normalized.startsWith(AGIMON_SCOPE_PREFIX) && normalized !== PO_EXTENSION;
}

function isSharedFilter(value: string): boolean {
  return value === AMBIENT_EXTENSION_FILTER || DISABLED_PI_BUILTINS.includes(value);
}

export function prunePoPiSettings(current: JsonObject, agentDirectory: string): JsonObject | undefined {
  const themePath = resolveSimple('/', poThemePath(agentDirectory));
  const extensions = stringList(current[EXTENSIONS_KEY]);
  const themes = stringList(current[THEMES_KEY]);
  const isPoTheme = (value: string) => resolveSimple(agentDirectory, value) === themePath;
  const hasPoSettings =
    extensions.includes(PO_EXTENSION) || themes.some(isPoTheme) || current[THEME_KEY] === PO_THEME_NAME;
  if (!hasPoSettings) return undefined;

  const keepFilters = extensions.some(isOtherAgimonDistribution);
  const next: JsonObject = { ...current };
  if (Array.isArray(current[EXTENSIONS_KEY])) {
    next[EXTENSIONS_KEY] = (current[EXTENSIONS_KEY] as unknown[]).filter(
      (value) => value !== PO_EXTENSION && (keepFilters || typeof value !== 'string' || !isSharedFilter(value)),
    );
  }
  if (Array.isArray(current[THEMES_KEY])) {
    next[THEMES_KEY] = (current[THEMES_KEY] as unknown[]).filter(
      (value) => typeof value !== 'string' || !isPoTheme(value),
    );
  }
  if (current[THEME_KEY] === PO_THEME_NAME) delete next[THEME_KEY];
  return next;
}
