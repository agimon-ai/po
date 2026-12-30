import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import type { ComputerPlanStep } from '@agimon-ai/po-core/liveDesktop';

import type { ComputerNamespaceDependencies, DelegatedNamespaceDependencies } from './type';

const NOT_ACTIVE = 'Computer use is not active for this session.';

const REQUEST_DECLARATIONS = `declare const computer: {
  /** Lists possible control targets, without screen contents. */
  targets(): Promise<ComputerUseTarget[]>;
  /**
   * Requests human approval. Resolves on activation after approval. Access lasts until the person stops it.
   * Call it again to change the access: one approval replaces what you have, so never stop first.
   * Prefer execution: 'background' for one window without recording. Only advertised operations can run; no focus, clicks, keystrokes or clipboard. Omit for exclusive control with separate approval.
   * access: 'see' is always needed; add 'control' only to click or type, 'record' only when the person wants a video.
   */
  request(options: { target: ComputerUseTarget; reason: string; access: ('see' | 'control' | 'record')[]; keepTrace?: boolean; execution?: 'background' }): Promise<{ phase: 'active'; execution?: 'background'; target?: ComputerUseTarget; expiresAt?: number }>;
};
type ComputerUseTarget = { scope: 'desktop' } | {
  bundleId: string; applicationName: string; processId: number; windowId: string; windowTitle: string;
};`;

const OBSERVATION = `interface ComputerObservation {
 runId: string; snapshotId: string; targetGeneration: string;
 applicationName: string; bundleId: string; windowTitle: string;
 elements: { ref: string; role: string; label?: string; value?: string; enabled: boolean; secure: boolean; focused?: boolean; fullscreen?: boolean; actions: string[]; nativeActions?: string[] }[];
 truncated?: boolean; nextOffset?: number; screenshotArtifact?: string;
 /** Capture ended while access continues. Failure does not produce a usable recording. */
 recordingEnded?: true;
 recordingFailed?: true;
}`;

const CONTROL_DECLARATIONS = `
  /**
   * Read-only. Observes the authorized window or whole desktop. A screenshot is shown to the model unless includeScreenshot is false.
   * save: true also keeps the screenshot in session artifacts and returns its path as screenshotArtifact.
   * root narrows to one subtree (an element ref, or on the desktop 'dock', 'menubar' or a window root id).
   * label (substring, any case) and role (exact, e.g. 'AXButton') filter elements.
   * skeleton: true returns only the outline (containers and interactive elements); use it first on large windows.
   * offset/limit page through matches; pass nextOffset back while it is present.
   */
  state(options?: {
    includeScreenshot?: boolean;
    skeleton?: boolean;
    save?: boolean;
    root?: string;
    label?: string;
    role?: string;
    offset?: number;
    limit?: number;
  }): Promise<ComputerObservation & { warning?: string }>;
  /**
   * Changes the application. One semantic action using ids from the latest state().
   * A receipt is not proof of delivery. For Po drafts check the exact named session and focused input, then read back the entire value on that same input. Never retype to verify.
   * key_press sends Enter, Tab or Escape once to a freshly observed focused text input advertising key_press under exclusive control. Optional text must exactly match the current value and is never typed. Never retry an uncertain result. set_value accepts {{ env.NAME }} or {{ secrets.NAME }}. Secrets need an approved single-window app and seal observations.
   * expand, collapse, toggle, check, uncheck and scroll_to take only the element; select takes value.
   * scroll amount is 'line', 'page' or a whole number from 1 to 100.
   * On a desktop window, use enter_fullscreen or exit_fullscreen only if listed. Verify fullscreen on the same window after acting.
   * perform runs one of the element's nativeActions, such as 'AXShowMenu'.
   * launch opens an installed app by bundle id or name on a whole-desktop grant; it needs no snapshot.
   */
  act(
    action:
      | ({ snapshotId: string; elementRef: string } & (
          | { kind: 'press' | 'focus' | 'expand' | 'collapse' | 'toggle' | 'check' | 'uncheck' | 'scroll_to' | 'enter_fullscreen' | 'exit_fullscreen' }
          | { kind: 'set_value' | 'select'; value: string }
          | { kind: 'type'; text: string }
          | { kind: 'key_press'; key: 'Enter' | 'Tab' | 'Escape'; text?: string }
          | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: 'line' | 'page' | number }
          | { kind: 'perform'; action: string }
        ))
      | { kind: 'launch'; app: string },
  ): Promise<{ applied: true } | { launched: true; bundleId: string; applicationName: string }>;
  /** Changes the application. Runs an allowlisted script with only the authorized program API. No screenshot unless asked. */
  run(options: { scriptPath: string; input: unknown; trusted?: boolean; includeScreenshot?: boolean }): Promise<{ result?: unknown; observation: ComputerObservation; logs: string[]; metrics?: { actions: number; observations: number; durationMs: number; outputBytes: number }; warning?: string }>;
  /** Asks the person to end the access. Call it only when they want that, never because a task is done. */
  stop(): Promise<{ phase: string }>;`;

/** Detached JSON: screenshots (base64) never travel through the return value. */
function detach(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (key, entry) => (key === 'screenshot' ? undefined : entry)) ?? 'null',
  );
}

function plain(value: unknown, member: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError(`computer.${member} expects an object.`);
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new TypeError(`computer.${member} does not accept "${unknown}".`);
  return value as Record<string, unknown>;
}

function optionalBoolean(options: Record<string, unknown>, member: string, key: string): boolean | undefined {
  const value = options[key];
  if (value !== undefined && typeof value !== 'boolean')
    throw new TypeError(`computer.${member} ${key} must be a boolean.`);
  return value;
}

function failureMessage(details: unknown): string {
  if (typeof details === 'string') return details;
  const failure = (details ?? {}) as {
    error?: unknown;
    completedActions?: unknown;
    outcomeUncertain?: unknown;
  };
  const message = typeof failure.error === 'string' ? failure.error : 'Computer use failed.';
  // Progress made before the failure must reach the caller so it never replays completed actions.
  return failure.completedActions === undefined
    ? message
    : `${message} (completedActions: ${JSON.stringify(failure.completedActions)}, outcomeUncertain: ${String(failure.outcomeUncertain)})`;
}

/** Room for a long walkthrough with its lines written out. A refused plan costs the work far more than a long one. */
const MAX_PLAN_STEPS = 40;
const MAX_STEP_TEXT = 1_000;
const PLAN_OWNERS: readonly string[] = ['fast', 'voice', 'main', 'person'];

/** A plan is taken whole or not at all. A step that Fast cannot act on would only stall it later. */
function planSteps(value: unknown, member: 'steer' | 'resume'): ComputerPlanStep[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > MAX_PLAN_STEPS)
    throw new TypeError(`computer.${member} steps must be a list of 1 to ${MAX_PLAN_STEPS} steps.`);
  return value.map((entry: unknown, index) => {
    const step = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const text = (key: 'do' | 'done'): string => {
      const words = step[key];
      if (typeof words !== 'string' || !words.trim())
        throw new TypeError(`computer.${member} step ${index + 1} needs ${key}.`);
      // safety-cap: the plan stays in every model request of the call.
      return words.trim().slice(0, MAX_STEP_TEXT);
    };
    if (!PLAN_OWNERS.includes(step.owner as string))
      throw new TypeError(`computer.${member} step ${index + 1} needs an owner: ${PLAN_OWNERS.join(', ')}.`);
    return { do: text('do'), done: text('done'), owner: step.owner as ComputerPlanStep['owner'] };
  });
}

const DELEGATED_DECLARATIONS = `type PlanStep = {
  /** One result to bring about, with the exact names on the screen. Not a button, a key or a position. For voice: the words to say. */
  do: string;
  /** What the screen shows, or what was said, once it is done. */
  done: string;
  /** fast uses the screen, voice only says it, main is you, person is for what only they can allow or know. */
  owner: 'fast' | 'voice' | 'main' | 'person';
};
declare const computer: {
  /** Main only. Request approval to record this same target with sound, Po voice and permitted microphone. */
  startRecording(): Promise<{ recording: 'off' | 'pending' | 'active' | 'ended' | 'error' }>;
  /** Main only. Check the current recorder. Active is not a saved video. Do not repeat a pending request. */
  recordingStatus(): Promise<'off' | 'pending' | 'active' | 'ended' | 'error'>;
  /** Main only. Request approval to end access and save the recording to this session. */
  stopRecording(): Promise<{ phase: string; recording: 'saved'; artifact: string } | { phase: string; recording: 'error' }>;
  /**
   * Fast computer use controls this Mac now. It works continuously and remembers its directions, steps and notes.
   * Give it one small task and go on: this returns at once, also while it is working. The person's words always win.
   * Say the goal, how to tell it is done and the limits that apply, for example "Find the newest entry and note its date".
   * marker is the one your direction rests on, from the person's message, a report or progress(). It is required once
   * the person has spoken to both of you. as names a subagent.
   * Pass issue.id as issue only when answering that open blocker. Otherwise it stays open.
   * steps is the whole route from here to the end, in order, at most 40. Fast never plans: it
   * does a direct instruction at once and rests on anything else until your steps arrive. direction is then the goal in
   * one sentence. Without steps, direction is one task.
   * Include any requested narration, each line right after the step that shows its page: the voice gets it as soon as that
   * page is there. A line that needs no page, such as a greeting, comes before the first step of fast. Never tell Fast or the voice to wait for the other.
   * accepted: false means it did not take the direction, for example because the person said stop or
   * has spoken since that marker. Do not work around it.
   * It never buys, sends, deletes or posts for an agent. Only the person can allow that.
   */
  steer(options: { direction: string; steps?: PlanStep[]; marker?: number; issue?: number; as?: string }): Promise<{ accepted: boolean; reason?: string }>;
  /**
   * What it did, and what it noted. A note marked unconfirmed was seen in the picture only. Reports are not proof.
   * wait: true returns when it stops working, takes a note or sets a marker, after at most a minute.
   * screen: true adds what was listed at its last look. Each step has the action and what was noted just before it.
   */
  progress(options?: { wait?: boolean; screen?: boolean }): Promise<{
    state: 'working' | 'paused' | 'waiting' | 'stopped' | 'off'; directions: { from: string; text: string }[];
    steps: { step: number; window?: string; action: string; note?: string }[];
    marker?: { id: number; step: number; reason: 'heard' | 'progress' | 'blocked' | 'waiting' | 'stuck' | 'question'; note?: string };
    issue?: { id: number; step: number; reason: 'heard' | 'progress' | 'blocked' | 'waiting' | 'stuck' | 'question'; note?: string };
    screen?: { secondsAgo: number; text: string };
    notes: { name: string; value?: string; page?: string; unconfirmed?: true }[]; said?: string;
  }>;
};`;

/** While Fast is on it is the only one that uses the screen. Every agent of the session can steer it. */
export function createDelegatedComputerNamespace(deps: DelegatedNamespaceDependencies): PoCodemodeNamespace {
  return {
    name: 'computer',
    access: {
      effect: 'write',
      members: {
        progress: { effect: 'read' },
        recordingStatus: { effect: 'read' },
        startRecording: { effect: 'session' },
        stopRecording: { effect: 'session' },
      },
    },
    approval: { startRecording: deps.recording.startPolicy, stopRecording: deps.recording.finishPolicy },
    guide: 'codemode-how-to-computer-use',
    summary: 'Steer Fast computer use, check its work, and request a recording with sound.',
    declarations: deps.delegate.decide
      ? DELEGATED_DECLARATIONS.replace(
          '  steer(options:',
          `  /** Main only. Decide the work a marker names, parked or still running. It is refused when the person has spoken since. For an earlier blocker pass issue.id as issue and give verified evidence. */
  decide(input: { marker: number; issue?: number; outcome: "complete" | "blocked" | "ask"; evidence: string }): Promise<{ accepted: boolean; reason?: string }>;
  /** Main only. Hold Fast while you plan. The voice tells the person why, so give one short plain reason. Resume as soon as the plan is ready. You are reminded until you do. */
  pause(input: { marker: number; reason: string }): Promise<{ accepted: boolean; reason?: string }>;
  /** Main only. Let Fast go on. direction and steps are the plan, as in steer. */
  resume(input: { marker: number; issue?: number; direction?: string; steps?: PlanStep[] }): Promise<{ accepted: boolean; reason?: string }>;
  steer(options:`,
        )
      : DELEGATED_DECLARATIONS,
    bind(run: PoCodemodeRun) {
      const guard = (): AbortSignal => {
        if (run.sessionId !== deps.sessionId) throw new Error('Computer use belongs to another session.');
        const signal = AbortSignal.any([run.signal, deps.lifetime]);
        signal.throwIfAborted();
        return signal;
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        ...(run.caller === 'main'
          ? {
              recordingStatus: async () => {
                const signal = guard();
                const status = await deps.recording.status();
                signal.throwIfAborted();
                return status;
              },
              // Approval replaces the active grant, so its receipt must outlive this binding.
              startRecording: async (requestId?: unknown) => {
                guard();
                return detach(await deps.recording.start(requestId, run.approvedCall?.approvalId, run.signal));
              },
              stopRecording: async (requestId?: unknown) => {
                guard();
                if (!run.approvedCall?.approvalId) throw new Error('Human approval is required to end access.');
                return detach(await deps.recording.finish(requestId, run.signal));
              },
            }
          : {}),
        ...(deps.delegate.decide && run.caller === 'main'
          ? {
              decide: async (options: unknown) => {
                guard();
                const { marker, issue, outcome, evidence } = plain(options, 'decide', [
                  'marker',
                  'issue',
                  'outcome',
                  'evidence',
                ]);
                if (issue !== undefined && (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1))
                  throw new TypeError('computer.decide issue must be the number of an open issue.');
                if (
                  typeof marker !== 'number' ||
                  !Number.isSafeInteger(marker) ||
                  marker < 1 ||
                  (outcome !== 'complete' && outcome !== 'blocked' && outcome !== 'ask') ||
                  typeof evidence !== 'string' ||
                  !evidence.trim() ||
                  evidence.length > 2000
                )
                  throw new TypeError('Name the review marker, outcome and the evidence for that decision.');
                return detach(
                  deps.delegate.decide!({
                    marker,
                    ...(issue !== undefined && { issue }),
                    outcome,
                    evidence: evidence.trim(),
                  }),
                );
              },
            }
          : {}),
        ...(deps.delegate.pause && deps.delegate.resume && run.caller === 'main'
          ? {
              pause: async (options: unknown) => {
                guard();
                const { marker, reason } = plain(options, 'pause', ['marker', 'reason']);
                if (typeof marker !== 'number' || !Number.isSafeInteger(marker) || marker < 1)
                  throw new TypeError('computer.pause marker must be the number of a marker.');
                if (typeof reason !== 'string' || !reason.trim() || reason.length > 300)
                  throw new TypeError('computer.pause reason must be 1 to 300 characters.');
                return detach(deps.delegate.pause!({ marker, reason: reason.trim() }));
              },
              resume: async (options: unknown) => {
                guard();
                const parsed = plain(options, 'resume', ['marker', 'issue', 'direction', 'steps']);
                const { marker, issue, direction } = parsed;
                if (typeof marker !== 'number' || !Number.isSafeInteger(marker) || marker < 1)
                  throw new TypeError('computer.resume marker must be the number of a marker.');
                if (issue !== undefined && (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1))
                  throw new TypeError('computer.resume issue must be the number of an open issue.');
                if (
                  direction !== undefined &&
                  (typeof direction !== 'string' || !direction.trim() || direction.length > 2_000)
                )
                  throw new TypeError('computer.resume direction must be 1 to 2000 characters.');
                const steps = planSteps(parsed.steps, 'resume');
                if (steps && direction === undefined)
                  throw new TypeError('computer.resume steps need a direction, the goal in one sentence.');
                return detach(
                  deps.delegate.resume!({
                    marker,
                    ...(typeof issue === 'number' ? { issue } : {}),
                    ...(typeof direction === 'string' ? { direction: direction.trim() } : {}),
                    ...(steps ? { steps } : {}),
                  }),
                );
              },
            }
          : {}),
        steer: async (options: unknown) => {
          guard();
          const parsed = plain(options, 'steer', ['direction', 'steps', 'marker', 'issue', 'as']);
          const { direction, as, marker, issue } = parsed;
          if (marker !== undefined && !(Number.isSafeInteger(marker) && Number(marker) > 0))
            throw new TypeError('computer.steer marker must be the number of a marker.');
          if (issue !== undefined && !(Number.isSafeInteger(issue) && Number(issue) > 0))
            throw new TypeError('computer.steer issue must be the number of an open issue.');
          if (typeof direction !== 'string' || !direction.trim() || direction.length > 2_000)
            throw new TypeError('computer.steer direction must be 1 to 2000 characters.');
          if (as !== undefined && (typeof as !== 'string' || !/^[\p{L}\p{N} _-]{1,40}$/u.test(as)))
            throw new TypeError('computer.steer as must be a short plain name.');
          const steps = planSteps(parsed.steps, 'steer');
          // The host knows who calls. A name only tells subagents apart, so nobody can pose as the person.
          const from = run.caller === 'main' ? 'main agent' : as ? 'agent ' + as : 'agent';
          return detach(
            deps.delegate.steer({
              direction: direction.trim(),
              from,
              ...(steps ? { steps } : {}),
              ...(marker === undefined ? {} : { marker: Number(marker) }),
              ...(issue === undefined ? {} : { issue: Number(issue) }),
            }),
          );
        },
        progress: async (options?: unknown) => {
          const signal = guard();
          const parsed = options === undefined ? {} : plain(options, 'progress', ['wait', 'screen']);
          const waitMs = optionalBoolean(parsed, 'progress', 'wait') === true ? 60_000 : 0;
          return detach(
            await deps.delegate.progress(
              { waitMs, ...(optionalBoolean(parsed, 'progress', 'screen') ? { screen: true } : {}) },
              signal,
            ),
          );
        },
      });
    },
  };
}

export function createComputerNamespace(deps: ComputerNamespaceDependencies): PoCodemodeNamespace {
  const operations = deps.operations;
  return {
    name: 'computer',
    access: {
      effect: 'write',
      members: {
        targets: { effect: 'read' },
        state: { effect: 'read' },
        request: { effect: 'session' },
        stop: { effect: 'session' },
      },
    },
    guide: 'codemode-how-to-computer-use',
    summary: operations
      ? 'Request human approval, observe or act within the authorized target, run an allowlisted script, or stop control.'
      : 'List computer-use targets and request to see, control or record one with human approval.',
    declarations: operations
      ? OBSERVATION + '\n' + REQUEST_DECLARATIONS.replace('};', `${CONTROL_DECLARATIONS}\n};`)
      : REQUEST_DECLARATIONS,
    approval: { request: deps.request.policy, ...(operations ? { stop: deps.request.stopPolicy } : {}) },
    bind(run: PoCodemodeRun) {
      const guard = (): AbortSignal => {
        if (run.sessionId !== deps.sessionId) throw new Error('Computer use belongs to another session.');
        run.signal.throwIfAborted();
        deps.lifetime.throwIfAborted();
        return AbortSignal.any([run.signal, deps.lifetime]);
      };
      const ready = {
        targets: async () => detach(await deps.request.targets(guard())),
        request: async (input: unknown) => {
          guard();
          return detach(await deps.request.activate(input, run.approvedCall?.approvalId, run.signal));
        },
      };
      if (!operations) return Object.assign(Object.create(null), ready);
      const finish = (
        member: string,
        tool: string,
        args: Record<string, unknown>,
        started: number,
        result: PoHeadlessToolResult,
      ): unknown => {
        const details = detach(result.details);
        const ok = result.isError !== true;
        run.record?.({
          name: `computer.${member}`,
          tool,
          args: detach(args) as Record<string, unknown>,
          ok,
          ms: Date.now() - started,
          // safety-cap: run record error preview bound
          ...(ok ? {} : { error: failureMessage(details).slice(0, 512) }),
          result: {
            content: result.content.filter((block) => block.type === 'text'),
            details,
          },
        });
        if (!ok) throw new Error(failureMessage(details));
        const warnings: string[] = [];
        for (const block of result.content) {
          if (block.type !== 'image') continue;
          const shown = run.emitImage?.({
            data: block.data,
            mimeType: block.mimeType,
          });
          // A refused image is not an action failure: the action already happened.
          if (shown?.emitted !== true)
            warnings.push(shown?.warning ?? 'Image not shown to the model: this host cannot show images.');
        }
        return warnings.length > 0
          ? {
              ...(details as Record<string, unknown>),
              warning: warnings.join(' '),
            }
          : details;
      };
      const call = async (
        member: string,
        tool: string,
        args: Record<string, unknown>,
        operation: (signal: AbortSignal) => Promise<PoHeadlessToolResult>,
      ): Promise<unknown> => {
        const signal = guard();
        if (!deps.isActive()) throw new Error(NOT_ACTIVE);
        const started = Date.now();
        return finish(member, tool, args, started, await operation(signal));
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        ...ready,
        state: async (options?: unknown) => {
          const parsed =
            options === undefined
              ? {}
              : plain(options, 'state', [
                  'includeScreenshot',
                  'skeleton',
                  'save',
                  'root',
                  'label',
                  'role',
                  'offset',
                  'limit',
                ]);
          const includeScreenshot = optionalBoolean(parsed, 'state', 'includeScreenshot');
          const saveScreenshot = optionalBoolean(parsed, 'state', 'save');
          const { save: _save, includeScreenshot: _include, ...query } = parsed;
          const args = {
            ...query,
            ...(includeScreenshot === undefined ? {} : { includeScreenshot }),
            ...(saveScreenshot === undefined ? {} : { saveScreenshot }),
          };
          // The broker checks root, label, role, offset and limit once for every caller.
          return call('state', 'computer_state', args, (signal) =>
            operations.state(args as Parameters<typeof operations.state>[0], signal, { trimForModel: false }),
          );
        },
        act: async (action: unknown) => {
          const parsed = plain(action, 'act', [
            'kind',
            'snapshotId',
            'elementRef',
            'value',
            'text',
            'key',
            'direction',
            'amount',
            'action',
            'app',
          ]);
          return call('act', 'computer_action', parsed, (signal) =>
            operations.act(parsed, signal, { trimForModel: false }),
          );
        },
        run: async (options: unknown) => {
          const parsed = plain(options, 'run', ['scriptPath', 'input', 'trusted', 'includeScreenshot']);
          if (typeof parsed.scriptPath !== 'string' || parsed.scriptPath.length === 0)
            throw new TypeError('computer.run scriptPath must be a non-empty string.');
          if (!('input' in parsed)) throw new TypeError('computer.run requires input.');
          const trusted = optionalBoolean(parsed, 'run', 'trusted');
          const includeScreenshot = optionalBoolean(parsed, 'run', 'includeScreenshot');
          const args = {
            scriptPath: parsed.scriptPath,
            input: parsed.input,
            trusted,
            includeScreenshot,
          };
          return call('run', 'computer_exec', args, (signal) => operations.run(args, signal, { trimForModel: false }));
        },
        stop: async () => {
          guard();
          if (!deps.isActive()) {
            // The person can press Stop while this waits for their decision.
            if (run.approvedCall) return { phase: 'inactive' };
            throw new Error(NOT_ACTIVE);
          }
          // Like request, stop replaces its own namespace. Revocation gates admission, not its receipt.
          return detach(await operations.stop(run.signal));
        },
      });
    },
  };
}
