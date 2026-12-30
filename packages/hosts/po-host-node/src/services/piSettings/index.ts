// sync: documented Node-only settings API; CLI startup and po init are its callers.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseJsonObject, type JsonObject } from '@agimon-ai/po-contract/json';
import { formatMessage, resolveEnvLocale, translateMessage, type LocaleCatalog } from '@agimon-ai/po-contract/locale';
import {
  isPoDispatcherManifest,
  normalizePiSettings,
  piSettingsPath,
  poDispatcherPath,
  poRuntimeDirectoryPure,
  poThemePath,
  prunePoPiSettings,
  serializePiSettings,
} from '@agimon-ai/po-contract/piSettings';
import { PACKAGE_MANIFEST } from '@agimon-ai/po-contract/poPackage';

const ATOMIC_FILE_SUFFIX = '.tmp';

function readSettingsJson(filePath: string): JsonObject {
  if (!fs.existsSync(filePath)) return {};
  return parseJsonObject(fs.readFileSync(filePath, 'utf8'), {});
}

function writeFileAtomicSync(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}${ATOMIC_FILE_SUFFIX}`;
  try {
    fs.writeFileSync(temporaryPath, content);
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/**
 * Whether a directory is the dispatcher package `po init` generated, by its manifest ownership marker.
 */
export function isPoDispatcherPackage(directory: string): boolean {
  let content: string;
  try {
    content = fs.readFileSync(path.join(directory, PACKAGE_MANIFEST), 'utf8');
  } catch {
    // No readable manifest, so it is not the dispatcher package.
    return false;
  }
  return isPoDispatcherManifest(content);
}

/**
 * Removes the entries `po init` and older `po sync` runs added to Pi's user agent directory.
 */
export function removePoPiSettings(agentDirectory: string): string[] {
  const removed: string[] = [];
  const settingsPath = piSettingsPath(agentDirectory);
  const next = prunePoPiSettings(normalizePiSettings(readSettingsJson(settingsPath)), agentDirectory);
  if (next) {
    writeFileAtomicSync(settingsPath, serializePiSettings(next));
    removed.push(settingsPath);
  }
  const themePath = poThemePath(agentDirectory);
  if (fs.lstatSync(themePath, { throwIfNoEntry: false })?.isFile()) {
    fs.rmSync(themePath, { force: true });
    removed.push(themePath);
  }
  const dispatcher = poDispatcherPath(agentDirectory);
  const stat = fs.lstatSync(dispatcher, { throwIfNoEntry: false });
  if (stat?.isDirectory() && isPoDispatcherPackage(dispatcher)) {
    fs.rmSync(dispatcher, { recursive: true, force: true });
    removed.push(dispatcher);
  }
  return removed;
}

/** Load a CLI language pack from the already prepared runtime, without installing or reading process globals. */
export async function loadRuntimeCliLocale(
  environment: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
  bundledCatalogs?: Readonly<Partial<Record<string, LocaleCatalog>>>,
): Promise<(key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string> {
  const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    formatMessage(fallback, vars);
  const locale = resolveEnvLocale(environment);
  const language = locale?.split('-')[0]?.toLowerCase();
  if (locale === undefined || language === undefined || language === 'en') return english;
  try {
    const runtime = poRuntimeDirectoryPure(homeDirectory, { ...environment, HOME: homeDirectory });
    // Require resolution also searches ancestor node_modules. Keep only the prepared runtime's copy.
    const name = `@agimon-ai/po-lang-${language}`;
    const root = fs.realpathSync(path.join(runtime, 'node_modules', name));
    const entry = fs.realpathSync(createRequire(path.join(runtime, 'package.json')).resolve(`${name}/cli`));
    if (!entry.startsWith(`${root}${path.sep}`)) return english;
    const pack = (await import(pathToFileURL(entry).href)) as { locale?: unknown; messages?: unknown };
    if (typeof pack.locale !== 'string') return english;
    const messages = bundledCatalogs === undefined ? pack.messages : bundledCatalogs[pack.locale];
    if (typeof messages !== 'object' || messages === null) return english;
    const catalogs = { [pack.locale]: messages as LocaleCatalog };
    return (key, fallback, vars) => translateMessage(catalogs, locale, key, fallback, vars);
  } catch {
    // Missing or unreadable packs retain English copy, just as an unprepared runtime does.
    return english;
  }
}
