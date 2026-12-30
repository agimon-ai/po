import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { McpHostSettings, McpServerRemoval } from './type';

export type { McpHostSettings, McpServerRemoval } from './type';

/** Beside `mcp.json` in Po's home, kept separate so MCP clients that read `mcp.json` never see it. */
export const MCP_SETTINGS_FILE = 'mcp-settings.json';
const AUTO_APPROVE_KEY = 'autoApproveDestructiveTools';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The file's object, or an empty one when it is missing. A malformed file is refused rather than overwritten. */
async function readDocument(fs: FileSystem, filePath: string): Promise<Record<string, unknown>> {
  const text = await readTextIfExists(fs, filePath, BACKGROUND_CONTEXT);
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${MCP_SETTINGS_FILE} is not valid JSON.`, { cause: error });
  }
  const document = record(parsed);
  if (!document) throw new Error(`${MCP_SETTINGS_FILE} must hold a JSON object.`);
  return document;
}

export function createMcpHostSettings(path: Path.Path, getFs: () => FileSystem | undefined): McpHostSettings {
  let autoApprove = false;
  let loaded: { path: string; read: Promise<boolean> } | undefined;
  const listeners = new Set<() => void>();
  const removalListeners = new Set<(removal: McpServerRemoval) => void>();
  const requireFs = () => {
    const fs = getFs();
    if (!fs) throw new Error('MCP settings need the host filesystem.');
    return fs;
  };
  const set = (enabled: boolean) => {
    if (autoApprove === enabled) return;
    autoApprove = enabled;
    for (const listener of listeners) listener();
  };
  return {
    autoApprove: () => autoApprove,
    load(filePath) {
      if (loaded?.path === filePath) return loaded.read;
      const read = (async () => {
        const document = await readDocument(requireFs(), filePath);
        set(document[AUTO_APPROVE_KEY] === true);
        return autoApprove;
      })();
      loaded = { path: filePath, read };
      // A failed read is retried by the next caller instead of pinning the failure.
      read.catch(() => {
        if (loaded?.read === read) loaded = undefined;
      });
      return read;
    },
    async setAutoApprove(filePath, enabled) {
      const fs = requireFs();
      const document = await readDocument(fs, filePath);
      await writeFileAtomic(
        fs,
        filePath,
        `${JSON.stringify({ ...document, [AUTO_APPROVE_KEY]: enabled }, null, 2)}\n`,
        BACKGROUND_CONTEXT,
        path,
      );
      loaded = { path: filePath, read: Promise.resolve(enabled) };
      set(enabled);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    serverRemoved(removal) {
      for (const listener of removalListeners) listener(removal);
    },
    onServerRemoved(listener) {
      removalListeners.add(listener);
      return () => {
        removalListeners.delete(listener);
      };
    },
  };
}
