import path from 'node:path';

import { AgentDesktopProtocolError, ComputerUseBackendError } from '../../dataTypes/computerUseErrors';
import { record, runAgentDesktop } from './agentDesktopCli';

const PINNED_VERSION = '1.3.1';
const SESSION_ID = /^run-[0-9]+-[0-9]+-[0-9]+$/u;
const WINDOW_ID = /^w-[0-9]+$/u;
const MAX_NAME_LENGTH = 256;
const MAX_ELEMENTS = 2000;

export type AgentDesktopAction =
  | { readonly kind: 'press' | 'focus' | 'expand' | 'collapse' | 'toggle' | 'check' | 'uncheck' | 'scroll_to' }
  | { readonly kind: 'set_value' | 'select'; readonly value: string }
  | { readonly kind: 'type'; readonly text: string }
  | {
      readonly kind: 'scroll';
      readonly direction: 'up' | 'down' | 'left' | 'right';
      readonly amount?: number | 'line' | 'page';
    }
  | { readonly kind: 'perform'; readonly action: string };

export interface AgentDesktopCursorSession {
  readonly stateRoot: string;
  readonly sessionId: string;
}

export interface AgentDesktopElement {
  readonly ref: string;
  readonly role: string;
  readonly name?: string;
  readonly states?: readonly string[];
  readonly availableActions?: readonly string[];
}

export interface AgentDesktopSnapshot {
  readonly app: string;
  readonly windowId: string;
  readonly snapshotId: string;
  readonly complete: boolean;
  readonly elements: readonly AgentDesktopElement[];
}

function absolute(executable: string): void {
  if (!path.isAbsolute(executable))
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'The agent-desktop executable path must be absolute.',
    });
}

function refusal(code: unknown, mutating: boolean): ComputerUseBackendError {
  switch (code) {
    case 'PERM_DENIED':
      return new ComputerUseBackendError({
        code: 'permission_required_on_mac',
        message: 'macOS permission is required.',
      });
    case 'STALE_REF':
    case 'AMBIGUOUS_TARGET':
    case 'ELEMENT_NOT_FOUND':
    case 'SNAPSHOT_NOT_FOUND':
    case 'WINDOW_NOT_FOUND':
    case 'APP_NOT_FOUND':
      return new ComputerUseBackendError({
        code: 'target_lost',
        message: 'The target window or element is no longer available.',
      });
    case 'ACTION_NOT_SUPPORTED':
    case 'POLICY_DENIED':
    case 'INVALID_ARGS':
      return new ComputerUseBackendError({
        code: 'unsupported_action',
        message: 'The target does not support this semantic action.',
      });
    default:
      return mutating
        ? new ComputerUseBackendError({
            code: 'outcome_uncertain',
            message: 'The action outcome could not be confirmed.',
          })
        : new ComputerUseBackendError({ code: 'internal_error', message: 'agent-desktop failed.' });
  }
}

async function run(
  executable: string,
  args: string[],
  command: string,
  options: {
    readonly cwd?: string;
    readonly env: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly stdin?: string;
  },
  mutating: boolean,
): Promise<Record<string, unknown>> {
  if (options.signal?.aborted === true)
    throw new ComputerUseBackendError({ code: 'request_cancelled', message: 'The desktop request was cancelled.' });
  try {
    const result = await runAgentDesktop(executable, args, command, {
      ...options,
      timeoutMs: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.ok) return result.data;
    // A mutation is a known refusal only when the CLI says nothing was delivered. Anything else may have landed.
    if (mutating && record(result.error?.disposition)?.delivery !== 'not_delivered')
      throw new ComputerUseBackendError({
        code: 'outcome_uncertain',
        message: 'The action outcome could not be confirmed.',
      });
    throw refusal(result.error?.code, mutating);
  } catch (error) {
    if (error instanceof ComputerUseBackendError) throw error;
    if (error instanceof AgentDesktopProtocolError && error.cancelled && !mutating)
      throw new ComputerUseBackendError({ code: 'request_cancelled', message: 'The desktop request was cancelled.' });
    throw new ComputerUseBackendError({
      code: mutating ? 'outcome_uncertain' : 'desktop_unavailable',
      message: mutating ? 'The action outcome could not be confirmed.' : 'An agent-desktop command failed.',
    });
  }
}

/** Confirms the bundled executable is the pinned agent-desktop release on macOS arm64. */
export async function probeAgentDesktop(executable: string, signal?: AbortSignal): Promise<{ version: string }> {
  absolute(executable);
  const data = await run(executable, ['version'], 'version', { env: {}, signal }, false);
  if (data.version !== PINNED_VERSION || data.os !== 'macos' || data.target !== 'aarch64')
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'The bundled agent-desktop release is not the pinned one.',
    });
  return { version: PINNED_VERSION };
}

function collect(tree: unknown, snapshotId: string): AgentDesktopElement[] {
  const elements: AgentDesktopElement[] = [];
  const prefix = `@${snapshotId}:e`;
  const visit = (node: unknown, depth: number): void => {
    const item = record(node);
    if (!item || depth > 64) return;
    const ref = item.ref_id;
    if (typeof ref === 'string' && ref.startsWith(prefix) && /^@[a-z0-9]+:e[0-9]+$/u.test(ref)) {
      if (elements.length >= MAX_ELEMENTS) throw new Error('Too many elements.');
      elements.push({
        ref,
        role: typeof item.role === 'string' ? item.role : 'unknown',
        // Values are deliberately dropped: they can hold secrets typed into fields.
        ...(typeof item.name === 'string' ? { name: item.name.slice(0, MAX_NAME_LENGTH) } : {}),
        ...(Array.isArray(item.states)
          ? {
              states: item.states.filter((s): s is string => typeof s === 'string'),
            }
          : {}),
        ...(Array.isArray(item.available_actions)
          ? {
              availableActions: item.available_actions.filter((action): action is string => typeof action === 'string'),
            }
          : {}),
      });
    }
    if (Array.isArray(item.children)) for (const child of item.children) visit(child, depth + 1);
  };
  visit(tree, 0);
  return elements;
}

function actionCommand(action: AgentDesktopAction, ref: string, sessionId: string) {
  const session = `--session=${sessionId}`;
  switch (action.kind) {
    case 'press':
      return { command: 'click', args: [ref, session] };
    case 'focus':
    case 'expand':
    case 'collapse':
    case 'toggle':
    case 'check':
    case 'uncheck':
      return { command: action.kind, args: [ref, session] };
    case 'scroll_to':
      return { command: 'scroll-to', args: [ref, session] };
    case 'scroll': {
      const amount =
        action.amount === undefined || action.amount === 'line' || action.amount === 'page' ? 1 : action.amount;
      if (
        !['up', 'down', 'left', 'right'].includes(action.direction) ||
        !Number.isInteger(amount) ||
        amount < 1 ||
        amount > 100
      )
        throw new ComputerUseBackendError({
          code: 'unsupported_action',
          message: 'A valid scroll direction and step count are required.',
        });
      return { command: 'scroll', args: [ref, `--direction=${action.direction}`, `--amount=${amount}`, session] };
    }
    case 'perform': {
      const command =
        action.action === 'AXPress' ? 'click' : action.action === 'AXShowMenu' ? 'right-click' : undefined;
      if (command === undefined)
        throw new ComputerUseBackendError({
          code: 'unsupported_action',
          message: 'There is no supported semantic equivalent for this action.',
        });
      return { command, args: [ref, session] };
    }
    case 'select':
    case 'set_value':
    case 'type': {
      const text = action.kind === 'type' ? action.text : action.value;
      if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text, 'utf8') > 10_000)
        throw new ComputerUseBackendError({
          code: 'unsupported_action',
          message: 'The text must be at most 10,000 UTF-8 bytes without NUL.',
        });
      if (action.kind === 'select') return { command: 'select', args: [session, '--', ref, text] };
      return { command: action.kind === 'type' ? 'type' : 'set-value', args: [ref, '--stdin', session], stdin: text };
    }
    default:
      throw new ComputerUseBackendError({
        code: 'unsupported_action',
        message: 'This semantic action is not supported.',
      });
  }
}

/** Host-only semantic wrapper. It does not issue arbitrary commands or headed input. */
export function createAgentDesktopWrapper(executable: string, session: AgentDesktopCursorSession) {
  absolute(executable);
  if (!path.isAbsolute(session.stateRoot) || !SESSION_ID.test(session.sessionId))
    throw new ComputerUseBackendError({
      code: 'desktop_unavailable',
      message: 'Invalid agent-desktop cursor session.',
    });
  const environment = { AGENT_DESKTOP_HOME: session.stateRoot };
  // Refs this session's snapshots returned, each bound to the app and window it came from.
  const issued = new Map<string, { app: string; windowId: string; element: AgentDesktopElement }>();
  let queue: Promise<unknown> = Promise.resolve();
  // One command at a time keeps snapshots and actions ordered within the private session.
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  function target(app: unknown, windowId: unknown): { app: string; windowId: string } {
    if (
      typeof app !== 'string' ||
      app === '' ||
      app.length > MAX_NAME_LENGTH ||
      /\p{Cc}/u.test(app) ||
      typeof windowId !== 'string' ||
      !WINDOW_ID.test(windowId)
    )
      throw new ComputerUseBackendError({
        code: 'target_invalid',
        message: 'A valid application name and window ID are required.',
      });
    return { app, windowId };
  }

  return {
    async snapshot(
      input: {
        readonly app: string;
        readonly windowId: string;
        readonly skeleton?: boolean;
        readonly root?: string;
        readonly windowTitle?: string;
      },
      signal?: AbortSignal,
    ): Promise<AgentDesktopSnapshot> {
      const { app, windowId } = target(input.app, input.windowId);
      return serial(async () => {
        if (input.root !== undefined) {
          const owner = issued.get(input.root);
          if (owner?.app !== app || owner.windowId !== windowId)
            throw new ComputerUseBackendError({
              code: 'target_invalid',
              message: 'The root ref was not returned by this window.',
            });
        }
        const data = await run(
          executable,
          [
            'snapshot',
            ...(input.root === undefined ? [`--app=${app}`, `--window-id=${windowId}`] : [`--root=${input.root}`]),
            ...(input.skeleton === true ? ['--skeleton'] : ['-i']),
            '--compact',
            `--session=${session.sessionId}`,
          ],
          'snapshot',
          { cwd: session.stateRoot, env: environment, signal },
          false,
        );
        const snapshotId = data.snapshot_id;
        const window = record(data.window);
        if (
          typeof snapshotId !== 'string' ||
          !/^[a-z0-9]+$/u.test(snapshotId) ||
          data.app !== app ||
          window?.id !== windowId ||
          (input.windowTitle !== undefined && window.title !== input.windowTitle)
        )
          throw new ComputerUseBackendError({
            code: 'target_lost',
            message: 'The snapshot did not match the requested window.',
          });
        let elements: AgentDesktopElement[];
        try {
          elements = collect(data.tree, snapshotId);
        } catch {
          throw new ComputerUseBackendError({ code: 'internal_error', message: 'Invalid agent-desktop snapshot.' });
        }
        // A new snapshot of a window supersedes its earlier refs.
        for (const [ref, owner] of issued) if (owner.app === app && owner.windowId === windowId) issued.delete(ref);
        for (const element of elements) issued.set(element.ref, { app, windowId, element });
        return {
          app,
          windowId,
          snapshotId,
          complete: data.complete !== false,
          elements,
        };
      });
    },
    async click(
      input: { readonly app: string; readonly windowId: string; readonly ref: string },
      signal?: AbortSignal,
    ) {
      return this.act({ ...input, action: { kind: 'press' } }, signal);
    },
    async act(
      input: {
        readonly app: string;
        readonly windowId: string;
        readonly ref: string;
        readonly action: AgentDesktopAction;
        /**
         * Sensitive writes only: permits set_value on a secure field. Runs after the ref is confirmed current and
         * immediately before the value is sent, so the caller can seal capture and revalidate the recipient.
         */
        readonly sensitive?: { readonly beforeDispatch: () => Promise<void> };
      },
      signal?: AbortSignal,
    ): Promise<{ applied: true; delivery: string }> {
      const { app, windowId } = target(input.app, input.windowId);
      const { ref, action } = input;
      const owner = issued.get(ref);
      if (owner?.app !== app || owner.windowId !== windowId)
        throw new ComputerUseBackendError({
          code: 'target_invalid',
          message: 'The ref was not returned by a snapshot of this window.',
        });
      return serial(async () => {
        // Revalidate after queueing: a newer snapshot may have superseded this ref.
        if (issued.get(ref) !== owner)
          throw new ComputerUseBackendError({
            code: 'stale_request',
            message: 'The ref was superseded by a newer snapshot.',
          });
        const blocked = input.sensitive === undefined ? ['secure', 'disabled', 'protected'] : ['disabled', 'protected'];
        if (
          owner.element.states?.some((state) => blocked.includes(state.toLowerCase())) ||
          (input.sensitive !== undefined && action.kind !== 'set_value')
        )
          throw new ComputerUseBackendError({
            code: 'unsupported_action',
            message: 'This element does not accept the requested action.',
          });
        const { command, args, stdin } = actionCommand(action, ref, session.sessionId);
        if (input.sensitive !== undefined) {
          await input.sensitive.beforeDispatch();
          if (issued.get(ref) !== owner)
            throw new ComputerUseBackendError({
              code: 'stale_request',
              message: 'The ref was superseded by a newer snapshot.',
            });
        }
        const data = await run(
          executable,
          [command, ...args],
          command,
          { cwd: session.stateRoot, env: environment, signal, stdin },
          true,
        );
        const delivery = record(data.disposition)?.delivery;
        if (delivery !== 'delivered_verified' && delivery !== 'delivered_unverified')
          throw new ComputerUseBackendError({
            code: 'outcome_uncertain',
            message: 'The action delivery was not confirmed.',
          });
        return { applied: true as const, delivery };
      });
    },
  };
}
