/**
 * Public availability check for a subagent launch.
 *
 * Lives in adapters rather than services: resolving the contract stats the
 * working directory and reads agent definitions off disk.
 */
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { AgentConfig, AgentScope } from '../../types/agent';
import { AgentDiscoveryService } from '../agentDiscovery';
import type { DiscoveryIo } from '../agentProjectRoot';
import { getConfigDirName } from '../configDir';

export interface SubagentLaunchContractInput {
  /** The admitted filesystem; the caller's host binds it. */
  path: Path.Path;
  fs: FileSystem;
  environment?: Readonly<Record<string, string | undefined>>;
  homeDirectory: string;
  agent: string;
  cwd: string;
  task?: string;
  agentScope?: AgentScope;
  context?: 'fresh' | 'fork';
  skill?: string | string[] | boolean;
  artifacts?: boolean;
}

export interface SubagentLaunchContract {
  agent: AgentConfig;
  cwd: string;
  context: 'fresh' | 'fork';
}

export type SubagentLaunchContractResult =
  | { ok: true; contract: SubagentLaunchContract }
  | { ok: false; code: 'invalid_cwd' | 'missing_agent'; message: string };

/** Lightweight public availability check using Po Team's discovery rules. */
export async function resolveSubagentLaunchContract(
  input: SubagentLaunchContractInput,
): Promise<SubagentLaunchContractResult> {
  let cwd = input.cwd;
  const environment = input.environment ?? {};
  const io: DiscoveryIo = {
    path: input.path,
    fs: input.fs,
    context: BACKGROUND_CONTEXT,
    environment,
    homeDirectory: input.homeDirectory,
    configDirName: await getConfigDirName(input.path, environment, input.fs, BACKGROUND_CONTEXT),
  };
  try {
    cwd = getOrThrow(await io.fs.absolutePath(cwd, io.context));
    const canonical = getOrThrow(await io.fs.canonicalPath(cwd, io.context));
    if (getOrThrow(await io.fs.fileInfo(canonical, io.context)).kind !== 'directory') {
      return { ok: false, code: 'invalid_cwd', message: `cwd '${cwd}' is not a directory.` };
    }
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : '';
    return { ok: false, code: 'invalid_cwd', message: `cwd '${cwd}' is not a directory.${detail}` };
  }

  const agent = await new AgentDiscoveryService(io).find(cwd, input.agentScope ?? 'both', input.agent);
  if (!agent) return { ok: false, code: 'missing_agent', message: `Unknown agent: ${input.agent}` };

  return {
    ok: true,
    contract: { agent, cwd, context: input.context ?? agent.defaultContext ?? 'fresh' },
  };
}
