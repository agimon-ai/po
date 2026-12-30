import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { BoundaryResolver } from '../boundaryResolver';
import { runCheck } from '../checkService';
import { ConfigLoader } from '../configLoader';
import { EvalCache } from '../evalCache';
import { EvalEngine } from '../evalEngine';
import { getDesignPatterns } from '../patternService';
import { PluginResolver } from '../pluginResolver';
import { PreflightChecker } from '../preflightChecker';
import { reviewEach } from '../reviewLimiter';
import { RuleResolver } from '../ruleResolver';
import { createWorkspaceEngine } from '../workspaceEngine';
import { MAX_FILES } from './limits';
import type { LintCore, LintCoreOptions } from './type';

export { MAX_FILES };

function isWithin(path: Path.Path, root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** One session-local instance, with immutable completion capabilities supplied for each check. */
export function createLintCore(options: LintCoreOptions): LintCore {
  const { path, engine: compiler = createWorkspaceEngine() } = options;
  const workspaceRoot = path.resolve(options.workspaceRoot);
  let canonicalRoot = workspaceRoot;
  let configLoader: ConfigLoader | undefined;
  const loader = (): ConfigLoader =>
    (configLoader ??= new ConfigLoader(
      options.fs,
      new PluginResolver(options.fs, path, options.moduleLoader, options.invocation),
      compiler.merger,
      {
        invocation: options.invocation,
        signal: cache.signal,
        path,
        workspaceRoot: canonicalRoot,
        homeDirectory: options.homeDirectory,
      },
      compiler.prepareDocument,
    ));
  const boundaryResolver = new BoundaryResolver(path, compiler);
  const ruleResolver = new RuleResolver(path);
  const preflightChecker = new PreflightChecker(path, boundaryResolver, ruleResolver);
  const cache = new EvalCache();
  const engine = new EvalEngine(cache, { fs: options.fs });

  const canonical = async (input: string, signal?: AbortSignal, allowMissing = false): Promise<string> => {
    signal?.throwIfAborted();
    if (typeof input !== 'string' || !input || input.includes('\0') || input.length > 4096)
      throw new TypeError('Invalid file path.');
    const absolute = path.resolve(workspaceRoot, input);
    const io = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    const root = getOrThrow(await options.fs.canonicalPath(workspaceRoot, io));
    canonicalRoot = root;
    if (!isWithin(path, workspaceRoot, absolute) && !isWithin(path, root, absolute))
      throw new Error('File is outside the workspace.');
    let ancestor = absolute;
    for (;;) {
      const resolved = await options.fs.canonicalPath(ancestor, io);
      if (resolved.ok) {
        if (!isWithin(path, root, resolved.value)) throw new Error('File resolves outside the workspace.');
        if (!allowMissing) return resolved.value;
        const info = getOrThrow(await options.fs.fileInfo(resolved.value, io));
        const kind = ancestor === absolute ? 'file' : 'directory';
        if (info.kind !== kind) throw new Error(`Lint patterns require a ${kind}: ${ancestor}`);
        return path.join(resolved.value, path.relative(ancestor, absolute));
      }
      if (!allowMissing || resolved.error.code !== 'not_found' || ancestor === root || ancestor === workspaceRoot)
        return getOrThrow(resolved);
      // A dangling symlink has no canonical path, but it is not a missing path component.
      const info = await options.fs.fileInfo(ancestor, io);
      if (info.ok) throw new Error(`Cannot resolve lint path: ${ancestor}`);
      if (info.error.code !== 'not_found') getOrThrow(info);
      ancestor = path.dirname(ancestor);
    }
  };
  const patternsForPath: LintCore['patternsForPath'] = async (file, signal) => {
    const resolved = await canonical(file, signal, true);
    return [resolved, getDesignPatterns(path, resolved, await loader().load(resolved))];
  };

  return {
    async load(file) {
      const resolved = await canonical(file);
      return loader().load(resolved);
    },
    async patterns(file) {
      return (await patternsForPath(file))[1];
    },
    patternsForPath,
    async boundary(file) {
      const resolved = await canonical(file);
      const config = await loader().load(resolved);
      const boundary = boundaryResolver.resolve(resolved, config.boundaries, config.configRoot);
      return {
        boundaryId: boundary?.boundaryId ?? resolved,
        ...(boundary ? { boundaryName: boundary.name } : {}),
        configRoot: config.configRoot,
      };
    },
    join: () => cache.join(),
    close: () => cache.close(),
    invalidate() {
      // A new loader brings a new plugin resolver, so rule plugins are read from disk again too.
      configLoader = undefined;
      cache.clear();
    },
    async check(files, request = {}) {
      if (!Array.isArray(files) || files.length > MAX_FILES) throw new TypeError(`Supply at most ${MAX_FILES} files.`);
      if (request.mode !== undefined && !['rules', 'preflight', 'full'].includes(request.mode))
        throw new TypeError('Invalid review mode.');
      const resolved = await reviewEach(
        files,
        (file, signal) => canonical(file, signal),
        options.invocation ?? request.invocation,
        request.signal,
      );
      return runCheck(
        {
          configLoader: loader(),
          boundaryResolver,
          ruleResolver,
          preflightChecker,
          evaluate: (batch, rules, boundary, evaluation) => engine.evaluateBoundary(batch, rules, boundary, evaluation),
        },
        [...new Set(resolved)],
        { ...request, path, invocation: options.invocation ?? request.invocation },
      );
    },
  };
}
