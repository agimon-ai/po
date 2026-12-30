// User-facing extension config, read from ~/.pi/agent/antigravity-bridge.json and
// the project .pi/antigravity-bridge.json, project keys overriding global ones.

import { error as logError } from './debug.js';
import type { ConfigFileSystem } from './fs.js';

export interface ConfiguredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  /** USD per million tokens, overriding the built-in Gemini API prices. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface Config {
  /** Antigravity CLI executable. Default `agy`. */
  command?: string;
  /** Arguments that start its ACP server. Default `['acp']`. */
  args?: string[];
  /** ACP auth method sent before each process opens sessions. Unset (default) reuses agy's stored sign-in. */
  authMethod?: string;
  /** Extra models to offer before Antigravity reports its own list. */
  models?: ConfiguredModel[];
  /** Context window and output cap for models Antigravity does not describe. */
  contextWindow?: number;
  maxTokens?: number;
  /** How long a cancelled prompt may take to settle before the process is killed. */
  cancelTimeoutMs?: number;
  /** How long a session's agy process may sit with no open prompt before it is stopped. Default 10 minutes. */
  idleTimeoutMs?: number;
}

function readJson(fs: ConfigFileSystem, path: string): Config {
  if (!fs.existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(fs.readFileSync(path, 'utf-8'));
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected an object');
    return value as Config;
  } catch (error) {
    logError(`antigravity-bridge: failed to parse ${path}: ${error}`);
    return {};
  }
}

/** Without a workspace only the global file applies. */
export function loadConfig(fs: ConfigFileSystem, cwd: string | undefined, homeDir: string = fs.homedir()): Config {
  return {
    ...readJson(fs, fs.join(homeDir, '.pi', 'agent', 'antigravity-bridge.json')),
    ...(cwd ? readJson(fs, fs.join(cwd, '.pi', 'antigravity-bridge.json')) : {}),
  };
}

/** True when this config uses the standard managed `agy` home and stored sign-in. */
export function usesStandardBridgeProfile(config: Config): boolean {
  return (
    (config.command === undefined || config.command === 'agy') &&
    config.args === undefined &&
    config.authMethod === undefined
  );
}
