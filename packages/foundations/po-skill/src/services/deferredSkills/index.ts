import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import {
  type BuildSystemPromptOptions,
  formatSkillsForPrompt,
  getAgentDir,
  loadSkills,
  type Skill,
  stripFrontmatter,
} from '@earendil-works/pi-coding-agent';
import { Cause, Deferred, Effect, Exit, type Path, Result } from 'effect';

import { SkillDiscoveryError } from '../../dataTypes/skillDiscoveryErrors';
import type { DeferredSkillLoaderOptions, DeferredSkillSnapshot } from '../../types/skills';

export type { DeferredSkillLoaderOptions, DeferredSkillSnapshot } from '../../types/skills';

const PI_PACKAGE = '@earendil-works/pi-coding-agent';
const PACKAGE_MANIFEST = 'package.json';
// A fresh worker takes ~240 ms to import Pi's main entry but ~20 ms for this module alone, and
// every session spawns one. ponytail: not in Pi's exports map, so a Pi release that moves it
// falls back to the main entry (slow, still correct); deferredSkills.test.ts pins the path.
const PI_SKILLS_MODULE = ['dist', 'core', 'skills.js'];

async function installedPiModulePath(
  path: Path.Path,
  modulePath: string,
  cwd: string,
  fs: FileSystem,
): Promise<string> {
  const anchors = [process.argv[1], modulePath, path.join(cwd, PACKAGE_MANIFEST)];
  let cause: unknown;
  for (const anchor of anchors) {
    if (!anchor) continue;
    let directory = path.dirname(path.resolve(anchor));
    while (true) {
      const packageRoot = path.join(directory, 'node_modules', PI_PACKAGE);
      const manifestPath = path.join(packageRoot, PACKAGE_MANIFEST);
      try {
        const manifestRead = await fs.readTextFile(manifestPath, BACKGROUND_CONTEXT);
        if (manifestRead.ok) {
          const manifest = JSON.parse(manifestRead.value) as { main?: unknown };
          if (typeof manifest.main === 'string') {
            const entry = path.resolve(packageRoot, manifest.main);
            const skills = path.join(packageRoot, ...PI_SKILLS_MODULE);
            for (const candidate of [skills, entry]) {
              const exists = await fs.exists(candidate, BACKGROUND_CONTEXT);
              if (exists.ok && exists.value) return candidate;
            }
          }
        }
      } catch (error) {
        cause ??= error;
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw new Error(`Cannot resolve ${PI_PACKAGE} from the Po or host module trees`, { cause });
}

interface SkillWorkerPayload {
  skills: Skill[];
  diagnostics: Array<{ path?: string; message: string }>;
}

/**
 * One session's Po-selected skill inventory.
 *
 * Construction is deliberately cheap. `start()` schedules the synchronous Pi
 * walker after session_start returns, while `ready()` is the single promise the
 * first input awaits before Pi expands `/skill:name`.
 */
export class DeferredSkillLoader {
  readonly #options: DeferredSkillLoaderOptions;
  #promise: Promise<DeferredSkillSnapshot> | undefined;

  static readonly discover = Effect.fnUntraced(function* (
    path: Path.Path,
    cwd: string,
    skillPaths: readonly string[],
    fs: FileSystem,
    workerThreads?: PoWorkerThreadsService,
  ) {
    const moduleUrl = yield* Effect.result(
      Effect.gen(function* () {
        const anchor = yield* path.fromFileUrl(new URL(import.meta.url));
        const candidate = yield* Effect.tryPromise({
          try: () => installedPiModulePath(path, anchor, cwd, fs),
          catch: (cause) =>
            new SkillDiscoveryError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
        });
        return yield* path.toFileUrl(candidate);
      }),
    );
    if (Result.isFailure(moduleUrl)) return { skills: [], diagnostics: [cwd + ': ' + moduleUrl.failure.message] };
    return yield* Effect.promise((signal) =>
      new DeferredSkillLoader({
        cwd,
        skillPaths,
        signal,
        piModuleUrl: moduleUrl.success.href,
        workerThreads,
      }).ready(),
    );
  });

  constructor(options: DeferredSkillLoaderOptions) {
    this.#options = options;
  }

  start(): Promise<DeferredSkillSnapshot> {
    if (this.#promise) return this.#promise;

    if (!this.#options.schedule && !this.#options.load) {
      this.#promise = this.#loadInWorker();
      return this.#promise;
    }

    const schedule = this.#options.schedule ?? ((load: () => void) => setImmediate(load));
    const { invocation, signal } = this.#options;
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
      const done = yield* Deferred.make<DeferredSkillSnapshot>();
      const fail = (error: unknown): void => {
        Deferred.doneUnsafe(done, Exit.succeed(this.#failure(error)));
      };
      try {
        schedule(() => {
          try {
            Deferred.doneUnsafe(done, Exit.succeed(this.#load()));
          } catch (error) {
            fail(error);
          }
        });
      } catch (error) {
        fail(error);
      }
      return yield* Deferred.await(done);
    });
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

  #loadOptions(): { cwd: string; agentDir: string; skillPaths: string[]; includeDefaults: boolean } {
    return {
      cwd: this.#options.cwd,
      agentDir: this.#options.agentDir ?? getAgentDir(),
      skillPaths: [...this.#options.skillPaths],
      includeDefaults: false,
    };
  }

  #snapshot(result: {
    skills: Skill[];
    diagnostics: Array<{ path?: string; message: string }>;
  }): DeferredSkillSnapshot {
    return {
      skills: result.skills,
      diagnostics: result.diagnostics.map(
        (diagnostic) => `${diagnostic.path ?? this.#options.cwd}: ${diagnostic.message}`,
      ),
    };
  }

  #failure(error: unknown): DeferredSkillSnapshot {
    return {
      skills: [],
      diagnostics: [`${this.#options.cwd}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }

  #load(): DeferredSkillSnapshot {
    return this.#snapshot((this.#options.load ?? loadSkills)(this.#loadOptions()));
  }

  async #loadInWorker(): Promise<DeferredSkillSnapshot> {
    let piModuleUrl: string;
    try {
      piModuleUrl = this.#options.piModuleUrl ?? import.meta.resolve(PI_PACKAGE);
    } catch (error) {
      return this.#failure(error);
    }
    const { signal, workerThreads } = this.#options;
    if (signal?.aborted) return this.#failure(signal.reason);
    if (!workerThreads?.loadSkills) {
      return this.#failure(new Error('WorkerThreads host service is required for off-thread skill discovery'));
    }
    try {
      const message = await workerThreads.loadSkills({
        moduleUrl: piModuleUrl,
        loadOptions: this.#loadOptions(),
        signal,
      });
      if (!message.ok || !message.result) {
        return this.#failure(message.error ?? 'Skill worker failed');
      }
      return this.#snapshot(message.result as unknown as SkillWorkerPayload);
    } catch (error) {
      if (signal?.aborted) return this.#failure(signal.reason);
      return this.#failure(error);
    }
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
 * Expands a deferred `/skill:name` before Pi consults its synchronous inventory, reading the skill
 * through the injected `fs`. Without one, or when the file is gone, the command stays literal text.
 */
export async function expandDeferredSkillCommand(
  text: string,
  skills: readonly Skill[],
  fs?: FileSystem,
): Promise<string> {
  if (!fs || !text.startsWith('/skill:')) return text;
  const spaceIndex = text.indexOf(' ');
  const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
  const skill = skills.find((candidate) => candidate.name === skillName);
  if (!skill) return text;

  try {
    const args = spaceIndex === -1 ? '' : text.slice(spaceIndex + 1).trim();
    const source = await fs.readTextFile(skill.filePath, BACKGROUND_CONTEXT);
    if (!source.ok) return text;
    const body = stripFrontmatter(source.value).trim();
    const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
    return args ? `${skillBlock}\n\n${args}` : skillBlock;
  } catch {
    // Pi uses the same literal-text fallback if a skill disappears between
    // discovery and submission; the agent can still respond to the command.
    return text;
  }
}
