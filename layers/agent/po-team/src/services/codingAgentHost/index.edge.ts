import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
/**
 * The edge host has no coding agent installation and launches no executables,
 * so its config directory keeps the default name and paths resolve unchanged.
 */

const DEFAULT_CONFIG_DIR_NAME = '.pi';

type FileContext = Parameters<FileSystem['readTextFile']>[1];

/** A Durable Object starts no processes, so no external runtime is available. */
export async function canExecute(_filePath: string, _fs?: FileSystem, _context?: FileContext): Promise<boolean> {
  return false;
}
export async function resolveWatchPath(
  watchPath: string,
  _nativeRealpath?: (filePath: string) => Promise<string>,
): Promise<string> {
  return watchPath;
}

export async function resolveConfigDirName(
  _path: Path.Path,
  codingAgentModule?: unknown,
  _entryPoint?: string,
  _packageRoot?: string,
  _fs?: FileSystem,
  _context?: FileContext,
): Promise<string> {
  const value =
    codingAgentModule && typeof codingAgentModule === 'object'
      ? (codingAgentModule as { CONFIG_DIR_NAME?: unknown }).CONFIG_DIR_NAME
      : undefined;
  return typeof value === 'string' && value.trim() ? value : DEFAULT_CONFIG_DIR_NAME;
}

export async function discoverConfigDirName(
  _path: Path.Path,
  _packageRoot: string | undefined,
  _owner: object,
  _fs?: FileSystem,
  _context?: FileContext,
  _entryPoint?: string,
): Promise<string> {
  return DEFAULT_CONFIG_DIR_NAME;
}

export function resetConfigDirNameCache(): void {}
