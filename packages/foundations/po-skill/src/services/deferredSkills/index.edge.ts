import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { splitFrontmatter } from '@agimon-ai/po-domain/resources';
import type { BuildSystemPromptOptions, Skill } from '@earendil-works/pi-coding-agent';
import { Cause, Deferred, Effect, Exit, Path } from 'effect';

import { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import {
  SKILL_INVOCATION_PREFIX,
  type DeferredSkillLoaderOptions,
  type DeferredSkillSnapshot,
} from '../../types/skills';
import { formatSkillsForPrompt } from '../serverInventory/catalog';
import { walkDeferredPaths, loadSkills } from '../serverInventory/portable';

export type { DeferredSkillLoaderOptions, DeferredSkillSnapshot } from '../../types/skills';

/** One lazy snapshot per session loader. Invalidating never touches another session. */
export class DeferredSkillLoader {
  readonly #options: DeferredSkillLoaderOptions;
  #promise: Promise<DeferredSkillSnapshot> | undefined;

  constructor(options: DeferredSkillLoaderOptions) {
    this.#options = options;
  }

  start(): Promise<DeferredSkillSnapshot> {
    if (this.#promise) return this.#promise;
    const { invocation, schedule, signal } = this.#options;
    if (!invocation) {
      throw new Error('Deferred skill loader requires an admitted runtime invocation.');
    }
    if (signal?.aborted) {
      this.#promise = invocation
        .runExit(Effect.succeed(this.#failure(signal.reason)))
        .then((exit) => (Exit.isSuccess(exit) ? exit.value : this.#failure(signal.reason)));
      return this.#promise;
    }
    const program = Effect.gen({ self: this }, function* () {
      if (schedule) {
        const scheduled = yield* Deferred.make<void>();
        yield* Effect.try({
          try: () => schedule(() => Deferred.doneUnsafe(scheduled, Exit.void)),
          catch: (cause) =>
            new SkillDiscoveryError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
        });
        yield* Deferred.await(scheduled);
      }
      return yield* this.#load();
    }).pipe(Effect.catch((error: unknown) => Effect.succeed(this.#failure(error))));
    this.#promise = invocation
      .runExit(program, { signal })
      .then((exit) =>
        Exit.isSuccess(exit) ? exit.value : this.#failure(signal?.aborted ? signal.reason : Cause.squash(exit.cause)),
      );
    return this.#promise;
  }

  ready(): Promise<DeferredSkillSnapshot> {
    return this.start();
  }

  invalidate(): void {
    this.#promise = undefined;
  }

  #failure(error: unknown): DeferredSkillSnapshot {
    return {
      skills: [],
      diagnostics: [`${this.#options.cwd}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  #load(): Effect.Effect<DeferredSkillSnapshot, unknown> {
    return Effect.gen({ self: this }, function* () {
      const { cwd, load, fs, skillPaths, signal = new AbortController().signal } = this.#options;
      if (signal.aborted) return yield* Effect.fail(signal.reason);
      if (!load) {
        const diagnostics: string[] = [];
        if (!skillPaths.length) return { skills: [], diagnostics };
        if (!fs) return yield* new SkillDiscoveryError({ message: 'Session filesystem required', cause: undefined });
        const snapshot = yield* Effect.gen(function* () {
          const path = yield* Path.Path;
          const found = yield* walkDeferredPaths(
            path,
            fs,
            cwd,
            skillPaths,
            withAbortSignal(signal, BACKGROUND_CONTEXT),
            signal,
            diagnostics,
          );
          return loadSkills(path, found);
        }).pipe(Effect.provide(Path.layer));
        if (signal.aborted) return yield* Effect.fail(signal.reason);
        return { skills: snapshot.skills, diagnostics: [...snapshot.diagnostics, ...diagnostics] };
      }
      const result = yield* Effect.try({
        try: () =>
          load({
            cwd,
            agentDir: this.#options.agentDir ?? '',
            skillPaths: [...this.#options.skillPaths],
            includeDefaults: false,
          }),
        catch: (cause) =>
          new SkillDiscoveryError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
      });
      return {
        skills: result.skills,
        diagnostics: result.diagnostics.map((diagnostic) => `${diagnostic.path ?? cwd}: ${diagnostic.message}`),
      };
    });
  }
}

/** Appends only the inventory Pi would append for these deferred skills. */
export function buildPromptWithDeferredSkills(
  systemPrompt: string,
  options: BuildSystemPromptOptions,
  skills: Skill[],
): string {
  if (options.selectedTools && !options.selectedTools.includes('read')) return systemPrompt;
  return `${systemPrompt}${formatSkillsForPrompt(skills)}`;
}

/**
 * Expands a deferred `/skill:name` the way the Node build does, reading the skill through the
 * session file system. Without one, or when the file is gone, the command stays literal text.
 */
export async function expandDeferredSkillCommand(
  text: string,
  skills: readonly Skill[],
  fs?: FileSystem,
): Promise<string> {
  if (!fs || !text.startsWith(SKILL_INVOCATION_PREFIX)) return text;
  const spaceIndex = text.indexOf(' ');
  const prefix = SKILL_INVOCATION_PREFIX.length;
  const skillName = spaceIndex === -1 ? text.slice(prefix) : text.slice(prefix, spaceIndex);
  const skill = skills.find((candidate) => candidate.name === skillName);
  if (!skill) return text;
  const source = await fs.readTextFile(skill.filePath, BACKGROUND_CONTEXT);
  if (!source.ok) return text;
  let body: string;
  try {
    // Pi's stripFrontmatter drops a byte order mark and normalises line endings first.
    body = splitFrontmatter(source.value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')).body.trim();
  } catch {
    // The Node build keeps the literal command when the skill no longer parses.
    return text;
  }
  const args = spaceIndex === -1 ? '' : text.slice(spaceIndex + 1).trim();
  const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  return args ? `${skillBlock}\n\n${args}` : skillBlock;
}
