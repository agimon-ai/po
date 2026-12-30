import {
  WorkflowAuthorizationError,
  WorkflowConfigurationError,
  WorkflowExecutionError,
  WorkflowLifecycleError,
} from '../../dataTypes/workflowErrors';
import type {
  NativeTerminalDependencies,
  NativeTerminalSpawnInput,
  NativeTerminalViewer,
  WorkflowNativeTerminal,
} from '../NativeTerminalService/types';
import { terminalSocketPath } from './terminalSocket.edge';
import type { WorkflowHostOptions, WorkflowPty } from './type';

export async function ensureExecutablePayload(_binary: string): Promise<void> {
  throw new WorkflowExecutionError({
    message: 'Native workflow payloads are unavailable on this host.',
    code: 'WORKFLOW_PAYLOAD_UNAVAILABLE',
  });
}

interface Run {
  pty: WorkflowPty;
  viewers: number;
  exitCode?: number;
}

export class NativeTerminalService implements WorkflowNativeTerminal {
  private readonly runs = new Map<string, Run>();
  private readonly opening = new Map<string, Promise<WorkflowPty>>();

  constructor(
    private readonly options: WorkflowHostOptions,
    _dependencies: NativeTerminalDependencies = {},
  ) {}

  async available(): Promise<boolean> {
    return !!this.options.pty;
  }

  async spawn({ command, args, cwd, runKey }: NativeTerminalSpawnInput): Promise<{ pid: number }> {
    if (!runKey || this.opening.has(runKey) || this.runs.has(runKey)) {
      throw new WorkflowConfigurationError({
        message: 'Invalid or duplicate workflow PTY',
        code: 'WORKFLOW_PTY_INVALID',
      });
    }
    const grant = this.options.pty?.verify({ command, args: [...args], cwd, runKey });
    if (
      !grant ||
      grant.trustClass !== 'trusted-session' ||
      !Number.isSafeInteger(grant.incarnation) ||
      grant.incarnation < 1 ||
      ![grant.authority, grant.actor, grant.orgId, grant.workspaceRevision, grant.approvedOperation].every(
        (field) => typeof field === 'string' && field.trim(),
      )
    ) {
      throw Object.assign(
        new WorkflowAuthorizationError({
          message: 'Workflow PTY execution denied',
          code: 'WORKFLOW_PTY_EXECUTION_DENIED',
        }),
        { status: 403 },
      );
    }
    const opening = grant.open();
    this.opening.set(runKey, opening);
    try {
      const pty = await opening;
      const run: Run = { pty, viewers: 0 };
      this.runs.set(runKey, run);
      void pty.ended.then(
        (code) => {
          run.exitCode = code;
        },
        () => {
          run.exitCode = 1;
        },
      );
      return { pid: pty.pid };
    } finally {
      this.opening.delete(runKey);
    }
  }

  isHosted(key: string): boolean {
    return this.runs.has(key);
  }

  exitOf(key: string): { exited: boolean; exitCode?: number } | undefined {
    const run = this.runs.get(key);
    if (!run) return undefined;
    return run.exitCode === undefined ? { exited: false } : { exited: true, exitCode: run.exitCode };
  }

  ended(key: string): Promise<number> {
    return this.runs.get(key)?.pty.ended ?? Promise.resolve(0);
  }

  viewerCount(key: string): number {
    return this.runs.get(key)?.viewers ?? 0;
  }

  async attach(key: string, columns: number, rows: number): Promise<NativeTerminalViewer> {
    const run = this.runs.get(key);
    if (!run) {
      throw new WorkflowLifecycleError({
        message: 'Unknown workflow PTY',
        code: 'WORKFLOW_PTY_UNKNOWN',
      });
    }
    let detached = false;
    const current = (): WorkflowPty => {
      if (detached || this.runs.get(key) !== run) {
        throw new WorkflowLifecycleError({
          message: 'Detached workflow PTY',
          code: 'WORKFLOW_PTY_DETACHED',
        });
      }
      return run.pty;
    };
    await run.pty.resize(columns, rows);
    current();
    run.viewers++;
    return {
      snapshot: async () => current().snapshot(),
      resize: async (width, height) => current().resize(width, height),
      write: async (data) => {
        const send = current().approveInput(data);
        if (!send || run.exitCode !== undefined) {
          throw Object.assign(
            new WorkflowAuthorizationError({
              message: 'Workflow PTY input denied',
              code: 'WORKFLOW_PTY_INPUT_DENIED',
            }),
            { status: 403 },
          );
        }
        await send();
      },
      detach: () => {
        if (!detached) run.viewers--;
        detached = true;
      },
    };
  }

  async kill(key: string): Promise<void> {
    const opening = this.opening.get(key);
    if (opening) await opening;
    const run = this.runs.get(key);
    if (!run) return;
    await run.pty.kill();
    if (this.runs.get(key) === run) this.runs.delete(key);
  }

  async killRunPanes(runId: string | undefined, refs: readonly string[]): Promise<void> {
    const root = this.options.temporaryDirectory;
    for (const key of [...this.runs.keys(), ...this.opening.keys()]) {
      if (
        (runId && key.startsWith(`workflow-${runId}-`)) ||
        (root && refs.includes(terminalSocketPath('po-workflow-steps', key, root, this.options.environment.TMPDIR)))
      )
        await this.kill(key);
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.runs.keys(), ...this.opening.keys()].map((key) => this.kill(key)));
  }
}
