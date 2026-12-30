import { resolveInputPath, type FilePaths, type ResolveInputPathOptions } from '@agimon-ai/po-hashline/files';

import type { GrepParams } from '../../schemas/grepTool';

/** Builds ripgrep argv without spawning a process. */
export function argumentsFor(
  params: GrepParams,
  cwd: string,
  paths: FilePaths,
  hostRuntime?: ResolveInputPathOptions,
): string[] {
  const target = resolveInputPath(params.path ?? '.', cwd, paths, hostRuntime);
  const args = ['--color', 'never', '--no-heading', '--with-filename', '--line-number'];
  if (params.ignoreCase === true) args.push('--ignore-case');
  if (params.literal === true) args.push('--fixed-strings');
  if (params.context !== undefined) args.push('--context', String(params.context));
  if (params.glob !== undefined) args.push('--glob', params.glob);
  args.push('--', params.pattern, target);
  return args;
}
