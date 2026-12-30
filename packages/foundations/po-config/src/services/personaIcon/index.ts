import { getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import { iconDataUrl, isInsidePersona } from './core';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/**
 * Reads a persona icon into a bounded `data:` URL.
 *
 * The icon travels inside the journalled identity entry rather than through an
 * HTTP route. A route would leave a request-time filesystem resolution reachable
 * from the browser for the life of a session, defended on every request forever;
 * this resolves the path once, server side, at the moment the profile loads.
 *
 * The path comes from user-authored front-matter, so it is confined the same way
 * `buildPersonaPrompt` confines persona files: a symlink must not read outside
 * the persona directory.
 *
 * Every failure is silent and returns undefined. An avatar is decoration, and a
 * broken one must never stop a persona from loading. That includes a host whose
 * filesystem lacks the persona entirely, such as the edge.
 */
export type PersonaIconInspection =
  | { readonly status: 'ok'; readonly dataUrl: string }
  | { readonly status: 'missing' }
  | { readonly status: 'invalid' }
  | { readonly status: 'error' };

/**
 * Inspects a persona icon path while confining resolution inside `personaPath`.
 * Distinguishes a valid icon (`ok`), confirmed missing file (`missing`), rejected
 * path/format/size (`invalid`), and filesystem read errors (`error`).
 */
export async function inspectPersonaIconAsync(
  fs: FileSystem,
  personaPath: string,
  iconRelative: string,
  context: IoContext,
  path: ConfigPath,
): Promise<PersonaIconInspection> {
  if (path.isAbsolute(iconRelative)) return { status: 'invalid' };

  try {
    const realPersonaPath = getOrThrow(await fs.canonicalPath(personaPath, context));
    const iconPath = path.resolve(realPersonaPath, iconRelative);
    if (!getOrThrow(await fs.exists(iconPath, context))) return { status: 'missing' };

    const realIconPath = getOrThrow(await fs.canonicalPath(iconPath, context));
    if (!isInsidePersona(path, realPersonaPath, realIconPath)) return { status: 'invalid' };
    if (getOrThrow(await fs.fileInfo(realIconPath, context)).kind !== 'file') return { status: 'invalid' };

    const dataUrl = iconDataUrl(getOrThrow(await fs.readBinaryFile(realIconPath, context)));
    return dataUrl === undefined ? { status: 'invalid' } : { status: 'ok', dataUrl };
  } catch {
    return { status: 'error' };
  }
}

export async function readPersonaIconAsync(
  fs: FileSystem,
  personaPath: string,
  iconRelative: string,
  context: IoContext,
  path: ConfigPath,
): Promise<string | undefined> {
  const result = await inspectPersonaIconAsync(fs, personaPath, iconRelative, context, path);
  return result.status === 'ok' ? result.dataUrl : undefined;
}
