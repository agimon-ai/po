import { Effect } from 'effect';

import { HelpActivationError } from '../../dataTypes/helpActivationError';
import {
  PO_HELP_MAX_DIAGNOSTIC_LENGTH,
  PO_HELP_MAX_DIAGNOSTICS,
  PO_HELP_MAX_SKILLS,
  type PoHelpContribution,
  type PoHelpDiagnostic,
  type PoHelpSkill,
} from '../../schemas/helpService';
import type {
  HelpActivationDependencies,
  HelpActivationService,
  HelpRuntimeState,
  ResolvedHelpIndex,
} from '../../types/help';
import { runStandaloneHelp, helpError } from '../helpEffects';
import { MAX_AGGREGATE_LLMS_BYTES } from '../llmsContent';

const MAX_RESOLUTION_CONCURRENCY = 4;
const CANCELLATION_MESSAGE = 'Help activation was cancelled.';

interface LoadedSource {
  contribution: PoHelpContribution;
  index: ResolvedHelpIndex;
  skills: readonly PoHelpSkill[];
}

interface SourceOutcome {
  source: string;
  loaded?: LoadedSource;
  error?: unknown;
}

function cloneContribution(contribution: PoHelpContribution): PoHelpContribution {
  return {
    source: contribution.source,
    moduleUrl: contribution.moduleUrl,
    skills: contribution.skills.map((skill) => ({ ...skill })),
  };
}

function cloneState(state: HelpRuntimeState): HelpRuntimeState {
  return {
    activation: state.activation,
    skills: state.skills.map((skill) => ({ ...skill })),
    diagnostics: state.diagnostics.map((diagnostic) => ({ ...diagnostic })),
  };
}

function diagnostic(source: string, code: string, error: unknown): PoHelpDiagnostic {
  const raw = error instanceof Error ? error.message : String(error);
  const message = (raw || 'Unknown Help activation failure.').slice(0, PO_HELP_MAX_DIAGNOSTIC_LENGTH);
  return { source, code, message };
}

function contributionFingerprint(contributions: readonly PoHelpContribution[]): string {
  return JSON.stringify(
    contributions.map((contribution) => ({
      source: contribution.source,
      moduleUrl: contribution.moduleUrl,
      skills: contribution.skills,
    })),
  );
}

export class DefaultHelpActivationService implements HelpActivationService {
  private readonly dependencies: HelpActivationDependencies;
  private readonly listeners = new Set<(state: HelpRuntimeState) => void>();
  private contributions: PoHelpContribution[] = [];
  private fingerprint = '[]';
  private state: HelpRuntimeState = { activation: 'inactive', skills: [], diagnostics: [] };
  private settledState: HelpRuntimeState = { activation: 'inactive', skills: [], diagnostics: [] };
  private generation = 0;
  private controller: AbortController | undefined;
  private disposed = false;

  constructor(dependencies: HelpActivationDependencies) {
    this.dependencies = dependencies;
  }

  getState(): HelpRuntimeState {
    return cloneState(this.state);
  }

  replaceContributions(contributions: readonly PoHelpContribution[]): void {
    if (this.disposed) return;
    const next = contributions.map(cloneContribution).sort((left, right) => left.source.localeCompare(right.source));
    const fingerprint = contributionFingerprint(next);
    if (fingerprint === this.fingerprint) return;
    const previous = new Map(this.contributions.map((entry) => [entry.source, contributionFingerprint([entry])]));
    const retained = new Set(
      next
        .filter((entry) => previous.get(entry.source) === contributionFingerprint([entry]))
        .map((entry) => entry.source),
    );
    // A refresh may retain unchanged owners, never withdrawn or replaced ones.
    // Prune the rollback snapshot too, so cancellation cannot resurrect them.
    const skills = this.settledState.skills.filter((entry) => retained.has(entry.source));
    const diagnostics = this.settledState.diagnostics.filter((entry) => !entry.source || retained.has(entry.source));
    this.settledState = {
      activation: skills.length === 0 ? 'inactive' : diagnostics.length > 0 ? 'degraded' : 'active',
      skills,
      diagnostics,
    };
    this.contributions = next;
    this.fingerprint = fingerprint;
    if (this.state.activation !== 'inactive') {
      void this.activate().catch((error: unknown) => {
        // Activation failures publish a bounded settled state before rejecting.
        // Only unexpected implementation failures need an out-of-band report.
        if (error instanceof HelpActivationError) return;
        this.dependencies.onBackgroundError(error);
      });
    }
  }

  subscribe(listener: (state: HelpRuntimeState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(state: HelpRuntimeState): HelpRuntimeState {
    this.state = cloneState(state);
    if (state.activation !== 'activating') this.settledState = cloneState(state);
    this.dependencies.publisher.publish(this.state);
    for (const listener of this.listeners) listener(cloneState(this.state));
    return this.getState();
  }

  private loadSources(signal: AbortSignal): Effect.Effect<SourceOutcome[]> {
    const { resolver, materializer } = this.dependencies;
    return Effect.forEach(
      this.contributions,
      (contribution) =>
        Effect.gen(function* () {
          const index = yield* (
            resolver.resolveEffect?.(contribution, signal) ??
            Effect.tryPromise({ try: () => resolver.resolve(contribution, signal), catch: helpError })
          );
          const skills = yield* (
            materializer.materializeEffect?.(contribution, index, signal) ??
            Effect.tryPromise({ try: () => materializer.materialize(contribution, index, signal), catch: helpError })
          );
          return { source: contribution.source, loaded: { contribution, index, skills } };
        }).pipe(
          // A contributor may throw while constructing an Effect. Isolate that
          // source just like a rejected Promise, without catching interruption.
          Effect.catchDefect((cause) => Effect.fail(helpError(cause))),
          Effect.catch((error) => Effect.succeed({ source: contribution.source, error })),
        ),
      { concurrency: MAX_RESOLUTION_CONCURRENCY },
    );
  }

  async activate(externalSignal?: AbortSignal): Promise<HelpRuntimeState> {
    if (this.disposed) throw new HelpActivationError({ message: 'Help runtime is disposed.' });
    this.controller?.abort('Help activation generation replaced.');
    const controller = new AbortController();
    this.controller = controller;
    const generation = ++this.generation;
    const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
    const settledState = cloneState(this.settledState);
    this.publish({ activation: 'activating', skills: settledState.skills, diagnostics: settledState.diagnostics });
    try {
      // Public standalone Promise boundary. Interrupt even non-cooperative injected resolvers.
      const outcomes = await runStandaloneHelp(this.loadSources(signal), { signal });
      if (signal.aborted || generation !== this.generation) {
        throw new HelpActivationError({ message: CANCELLATION_MESSAGE });
      }

      const diagnostics: PoHelpDiagnostic[] = [];
      const loaded: LoadedSource[] = [];
      let aggregateBytes = 0;
      for (const outcome of outcomes) {
        if (!outcome) continue;
        if (outcome.error || !outcome.loaded) {
          diagnostics.push(diagnostic(outcome.source, 'HELP_SOURCE_FAILED', outcome.error));
          continue;
        }
        if (aggregateBytes + outcome.loaded.index.byteLength > MAX_AGGREGATE_LLMS_BYTES) {
          diagnostics.push(
            diagnostic(outcome.source, 'HELP_AGGREGATE_LIMIT', 'The aggregate llms.txt byte limit was exceeded.'),
          );
          continue;
        }
        aggregateBytes += outcome.loaded.index.byteLength;
        loaded.push(outcome.loaded);
      }

      const skills: PoHelpSkill[] = [];
      const names = new Set<string>();
      for (const source of loaded) {
        for (const skill of source.skills) {
          if (skills.length >= PO_HELP_MAX_SKILLS) {
            diagnostics.push(
              diagnostic(source.contribution.source, 'HELP_SKILL_LIMIT', 'The Help skill limit was reached.'),
            );
            break;
          }
          if (names.has(skill.name)) {
            diagnostics.push(
              diagnostic(
                source.contribution.source,
                'HELP_SKILL_COLLISION',
                `Help skill '${skill.name}' was already provided by an earlier package source.`,
              ),
            );
            continue;
          }
          names.add(skill.name);
          skills.push({ ...skill });
        }
      }

      const boundedDiagnostics = diagnostics.slice(0, PO_HELP_MAX_DIAGNOSTICS);
      if (skills.length === 0) {
        this.publish({ activation: 'inactive', skills: [], diagnostics: boundedDiagnostics });
        throw new HelpActivationError({ message: 'No package Help source could be activated.' });
      }
      return this.publish({
        activation: boundedDiagnostics.length > 0 ? 'degraded' : 'active',
        skills,
        diagnostics: boundedDiagnostics,
      });
    } catch (error) {
      if (generation === this.generation && this.state.activation === 'activating') this.publish(settledState);
      if (signal.aborted) throw new HelpActivationError({ message: CANCELLATION_MESSAGE });
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
  }

  deactivate(): HelpRuntimeState {
    this.generation += 1;
    this.controller?.abort('Help deactivated.');
    this.controller = undefined;
    return this.publish({ activation: 'inactive', skills: [], diagnostics: [] });
  }

  dispose(): void {
    if (this.disposed) return;
    this.deactivate();
    this.disposed = true;
    this.listeners.clear();
  }
}
