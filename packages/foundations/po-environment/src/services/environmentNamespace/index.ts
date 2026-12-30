import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Exit } from 'effect';

import type { EnvironmentStatus, PoEnvironmentService } from '../../types/environmentContract';
import { readEnvironment } from '../environmentService';

const UNAVAILABLE = 'po-environment is unavailable in this Po server, so the session environment is unknown.';

/** Reads this session's environment for code mode. Switching is a person's action, never an agent's. */
export function createEnvironmentNamespace(options: {
  sessionId: string;
  signal: AbortSignal;
  invocation: typeof PoInvocation.Service;
  environment(): PoEnvironmentService | undefined;
  assertAvailable(): void;
}): PoCodemodeNamespace {
  return {
    name: 'environment',
    access: { caller: 'main', effect: 'read' },
    summary:
      "Read this session's environment profile (such as development or production): which one it uses, whether it is the default or the session's own pick, and its fencing generation. Read-only; a person switches it.",
    declarations: `
interface EnvironmentStatus {
  sessionId: string;
  /** The profile this session uses now. */
  active: { key: string; label: string };
  /** 'default' follows the Settings default; 'session' is a person's pick for this session only. */
  source: 'default' | 'session';
  /** Changes whenever this session's profile may have changed; work tied to an older value must stop. */
  generation: number;
  default: { key: string; label: string };
  profiles: { key: string; label: string }[];
}
declare const environment: {
  /** Read this session's environment profile without changing it. */
  status(): Promise<EnvironmentStatus>;
};`,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('This namespace belongs to a different session.');
      const disposed = new AbortController();
      run.onDispose(() => {
        disposed.abort(new Error('The code-mode run is disposed.'));
      });
      const signal = AbortSignal.any([options.signal, run.signal, disposed.signal]);
      const assertActive = () => {
        signal.throwIfAborted();
        options.assertAvailable();
      };
      assertActive();
      const members: Record<string, unknown> = Object.create(null);
      members.status = async (input: unknown): Promise<EnvironmentStatus> => {
        assertActive();
        if (input !== undefined) throw new Error('status() does not accept arguments.');
        const service = options.environment();
        if (!service) throw new Error(UNAVAILABLE);
        const exit = await options.invocation.runExit(readEnvironment(service, options.sessionId), { signal });
        assertActive();
        if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
        const { effective, snapshot } = exit.value;
        return {
          sessionId: options.sessionId,
          active: { key: effective.profile.key, label: effective.profile.label },
          source: effective.source,
          generation: effective.generation,
          default: { key: snapshot.default.key, label: snapshot.default.label },
          profiles: snapshot.profiles.map(({ key, label }) => ({ key, label })),
        };
      };
      return members;
    },
  };
}
