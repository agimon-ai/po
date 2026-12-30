import { desktopControlState, desktopKeyTarget, matchesDesktopKey } from '@agimon-ai/po-core/liveDesktop';
import type {
  ComputerControlResult,
  ComputerControlReview,
  ComputerControlScreen,
} from '@agimon-ai/po-core/liveDesktop';
import { Reconciler, fingerprint } from '@agimon-ai/po-reconcile';
import { Effect, Semaphore } from 'effect';

import { computerIo, isComputerRetired, runComputer, type ComputerInvocation } from '../computerEffects';
import type { ReviewOperations } from './control';

// Session bindings, grants and window titles are not desktop identities. Whole-desktop
// and window grants overlap on the host's local desktop, so they share one fence.
export const desktopWriter = { permit: Semaphore.makeUnsafe(1), revision: 0 };

interface ReviewOptions {
  operations?: ReviewOperations;
  reserveRead?(): boolean;
  invocation?: ComputerInvocation;
  logger: { warn(message: string, detail: string): void };
  writerRevision?: number;
  initial: ComputerControlScreen;
  /** The background helper verifies the write before replying. Its next observation masks the value. */
  nativeValueCheck?: boolean;
  actor: string;
  intent: AbortSignal;
  signal: AbortSignal;
  active(): boolean;
  revision: number;
  readRevision(): number;
  staleRevision?(): number | undefined;
  onChange?(reason: 'context' | 'edit', screen?: ComputerControlScreen): void;
  retain?(screen: ComputerControlScreen, revision: number): void;
  read(): Promise<ComputerControlScreen | undefined>;
  dispatch(action: Record<string, unknown>, current: () => boolean): Promise<ComputerControlResult>;
}

const region = (ref: string) => ref.split(/[.@]/u)[0]!;

/** Include the grant, foreground window and transient modal roots. */
function frame(screen: ComputerControlScreen) {
  const resources = new Map<string, string>();
  const roots: string[] = [];
  const duplicates = new Set<string>();
  const controls: string[] = [];
  for (const node of screen.elements) {
    const { ref, role, label, enabled, secure } = node;
    const { actions, nativeActions } = desktopControlState(node);
    const key = 'ref:' + ref;
    if (resources.has(key)) duplicates.add(ref);
    const identity = fingerprint([
      ref,
      role,
      label,
      enabled,
      secure,
      node.fullscreen,
      node.focused,
      node.front,
      actions,
      nativeActions,
    ]);
    // A press turns this state around, so a step chosen before it changed is no longer the same step.
    resources.set(key, fingerprint([identity, node.expanded, node.selected, node.checked]));
    // Do not restart planning for passive labels, clock ticks, playback or scroll position.
    if (
      role &&
      ['AXButton', 'AXTextField', 'AXTextArea', 'AXCheckBox', 'AXComboBox', 'AXRadioButton', 'AXPopUpButton'].includes(
        role,
      )
    )
      controls.push(identity);
    resources.set('value:' + ref, fingerprint(secure ? undefined : node.value));
    if (role === 'AXWindow') resources.set('window:' + region(ref), identity);
    if (node.front || (role && ['AXSheet', 'AXDialog', 'AXAlert', 'AXMenu', 'AXPopover'].includes(role)))
      roots.push(identity);
  }
  for (const ref of duplicates) resources.delete('ref:' + ref);
  resources.set(
    'environment',
    fingerprint([screen.runId, screen.targetGeneration, screen.bundleId, screen.windowTitle, roots]),
  );
  resources.set('controls', fingerprint(controls));
  resources.set('answer', fingerprint([screen.truncated, ...resources]));
  return resources;
}

// Native errors can include screen or action contents in both the message and custom name.
function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const { name } = error;
  return ['AbortError', 'TimeoutError', 'TypeError', 'RangeError', 'SyntaxError'].includes(name) ? name : 'Error';
}

const invalid = (text: string) => ({ failed: true, disposition: 'invalid', text }) as const;
const unknown = {
  disposition: 'unknown',
  text: 'The action may have reached the app, but Desktop did not return a receipt.',
} as const;

type Node = ComputerControlScreen['elements'][number];
const place = (ref: string) => ref.split('@', 1)[0]!.replace(/^(\d+)-\d+(?=\.|$)/u, '$1');
const mark = (ref: string) => ref.split('@')[1];

/** A popup, such as browser suggestions, renumbers the windows of its app. The process, child path, role and
 * label still name the field, and the mark tells two windows apart. */
function findField(before: Node | undefined, screen: ComputerControlScreen): Node | undefined {
  if (!before) return undefined;
  const same = screen.elements.filter(
    (node) =>
      place(node.ref) === place(before.ref) &&
      node.role === before.role &&
      node.label === before.label &&
      node.enabled &&
      !node.secure,
  );
  const found = same.filter((node) =>
    mark(before.ref) === undefined ? node.ref === before.ref : mark(node.ref) === mark(before.ref),
  );
  return found.length === 1 ? found[0] : undefined;
}

/** One model turn. Only one native operation at a time, including reads. No background screenshots or audio. */
export function reviewScreen(options: ReviewOptions): ComputerControlReview {
  const { initial, intent, signal, actor } = options;
  const engine = new Reconciler();
  const base = engine.observe(frame(initial));
  let revision = options.revision;
  let writerRevision = options.writerRevision ?? desktopWriter.revision;
  const stale = () => options.readRevision() !== revision || writerRevision !== desktopWriter.revision;
  const lifetime = new AbortController();
  let closed = false;
  let busy = false;
  let uncertain = false;
  let warned = false;
  let dispatched = false;
  let edited = false;
  const fields = initial.elements.filter(
    (node) =>
      !node.secure && node.actions?.some((kind) => kind === 'type' || kind === 'set_value' || kind === 'key_press'),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> | undefined;
  const current = () =>
    !closed && !uncertain && !warned && !signal.aborted && !intent.aborted && options.active() && !stale();
  const warnFailure = (message: string, error: unknown) => {
    // Cancellation is expected, and retired invocations can no longer use host callbacks.
    if (!closed && !intent.aborted && !signal.aborted && !isComputerRetired(error))
      options.logger.warn(message, errorKind(error));
  };
  let latest = initial;
  let sample: ((screen: ComputerControlScreen) => void) | undefined;
  let observed = base;
  // Only samples from this review can add read constraints. Retain no detached frame.
  const samples = new WeakMap<ComputerControlScreen, typeof base>();
  const drifted = (key: string) => observed.get(key) !== base.get(key);
  // A caller can use this exact sample for the next proposal, never as its dispatch fence.
  const retain = () => {
    if (
      !options.retain ||
      !current() ||
      latest === initial ||
      latest.runId !== initial.runId ||
      latest.targetGeneration !== initial.targetGeneration
    )
      return undefined;
    const copy = structuredClone(latest);
    options.retain(copy, revision);
    return copy;
  };
  function warn() {
    if (!options.onChange || closed || busy || dispatched || warned || intent.aborted || signal.aborted) return;
    const screen = retain();
    warned = true;
    options.onChange(edited ? 'edit' : 'context', screen);
  }
  const read = async () => {
    try {
      if (!current() || options.reserveRead?.() === false || !current()) {
        uncertain = true;
        return;
      }
      const screen = await options.read();
      if (!screen || !screen.snapshotId) {
        uncertain = true;
        return;
      }
      observed = engine.observe(frame(screen));
      latest = screen;
      // A form disappearing during navigation is a context change, not an edit to that form.
      if (
        !dispatched &&
        !drifted('environment') &&
        fields.some((field) => observed.has('ref:' + field.ref) && drifted('value:' + field.ref))
      )
        edited = true;
    } catch (error) {
      uncertain = true;
      warnFailure('Could not read the screen during action review.', error);
    }
  };
  function schedule() {
    if (!current() || busy) return;
    timer = setTimeout(() => {
      if (!current() || busy) {
        if (stale()) {
          edited = true;
          warn();
        }
        return;
      }
      reading = read()
        .then(() => {
          if (stale()) edited = true;
          if (drifted('environment') || (!sample && (edited || drifted('controls')))) warn();
          else if (sample && !busy && !dispatched && current()) {
            // A detached copy, deliberately not registered in the grant's observation table.
            const copy = structuredClone(latest);
            samples.set(copy, observed);
            sample(copy);
          }
        })
        .finally(() => {
          reading = undefined;
          schedule();
        });
    }, 350);
  }
  schedule();
  const replan = (reason?: string) => ({
    disposition: 'changed' as const,
    text:
      reason ??
      (edited
        ? 'A field changed before dispatch. Preserve the edit and check the form against the latest request.'
        : uncertain
          ? 'The screen could not be read before dispatch. Get a fresh view of the target.'
          : 'The reviewed screen or request is no longer current. Recheck the latest direction and target.'),
    ...(edited || stale() ? { preserveEdits: true as const } : {}),
    screen: retain(),
  });
  const validate = async () => {
    clearTimeout(timer);
    await reading;
    if (!current()) return false;
    // An in-flight sample may predate the decision. Always take one final sample.
    await read();
    return current();
  };
  const commitCandidate: NonNullable<ComputerControlReview['commitCandidate']> = async (input, evidence) => {
    const source = evidence.screen === undefined ? base : samples.get(evidence.screen);
    if (!source) return replan();
    // Include the value even for non-text controls. Never allow a caller to omit the target.
    const keys =
      evidence.refs && typeof input.elementRef === 'string'
        ? [input.elementRef, ...evidence.refs].flatMap((ref) => ['ref:' + ref, 'value:' + ref])
        : input.kind === 'launch'
          ? ['environment']
          : ['answer'];
    return dispatchReviewed(
      input,
      () => keys.every((key) => source.has(key) && source.get(key) === observed.get(key)),
      evidence,
    );
  };
  async function dispatchReviewed(
    input: Readonly<Record<string, unknown>>,
    evidenceCurrent?: () => boolean,
    evidence?: Parameters<NonNullable<ComputerControlReview['commitCandidate']>>[1],
  ): ReturnType<ComputerControlReview['commit']> {
    if (busy || (!options.operations && !current())) return replan();
    const action: Record<string, unknown> = structuredClone(input);
    const { kind, elementRef: ref } = action;
    if (typeof kind !== 'string') return invalid('Choose an action kind listed for the target.');
    const reads = ['environment'];
    const writes: string[] = [];
    let expected: Map<string, string> | undefined;
    let desired: string | undefined;
    if (kind !== 'launch') {
      if (typeof ref !== 'string' || action.snapshotId !== initial.snapshotId)
        return invalid('The reference and screen do not match. Choose a target from the latest observation.');
      const node = initial.elements.find((item) => item.ref === ref);
      if (!node || !base.has('ref:' + ref))
        return invalid('The target is missing from this screen. Locate it again by label and role.');
      if (node.secure) return invalid('This field is protected. Leave it for the person to fill.');
      if (!node.enabled) return invalid('This control is disabled. Check for required inputs or a blocking dialog.');
      if (!node.actions?.includes(kind))
        return invalid('This control does not offer that action. Check its listed actions and the enclosing control.');
      if (
        (kind === 'enter_fullscreen' || kind === 'exit_fullscreen') &&
        (node.role !== 'AXWindow' || node.fullscreen !== (kind === 'exit_fullscreen'))
      )
        return invalid('Check the window and its current fullscreen state. The requested state may already be set.');
      if (kind === 'perform' && !node.nativeActions?.includes(String(action.action)))
        return invalid('That native action is unavailable. Choose one listed on this control.');
      reads.push('ref:' + ref);
      const value = 'value:' + ref;
      writes.push(value);
      if (kind === 'key_press') {
        // A matching field value never proves that the key was delivered.
        if (options.nativeValueCheck)
          return invalid('Keys require exclusive control. Use an offered background action instead.');
        if (!matchesDesktopKey(desktopKeyTarget(initial), action))
          return invalid(
            'The key target could not be verified. Check the front window, focused field and exact value.',
          );
        reads.push(value);
      }
      if (kind === 'set_value' || kind === 'type') {
        // Native AX limits text to 2048 characters; a prefix cannot protect a replacement.
        if (node.value === undefined || node.value.length >= 2048)
          return invalid(
            'The complete field value is unavailable. Inspect the field without overwriting existing text.',
          );
        // Selection is unknown for type, except in a genuinely empty, focused field.
        // Missing focus evidence (older hosts) and truncated values cannot prove an insertion.
        if (kind === 'type' && (node.focused !== true || node.value !== ''))
          return invalid('Insertion needs an empty, focused field. Check focus and preserve any existing text.');
        const text = kind === 'set_value' ? action.value : action.text;
        if (typeof text !== 'string' || text.length >= 2048)
          return invalid('Provide the intended text as a string shorter than 2048 characters. Do not truncate it.');
        desired = text;
        expected = new Map([[value, fingerprint(text)]]);
      }
    }
    const id = fingerprint(action);
    const { operations } = options;
    const node = initial.elements.find((item) => item.ref === ref);
    const target = (screen: ComputerControlScreen, field?: Node) => [
      screen.runId,
      screen.targetGeneration,
      screen.bundleId,
      screen.windowTitle,
      field?.ref,
      field?.role,
      field?.label,
    ];
    const { snapshotId: _snapshot, ...args } = action;
    const identity = fingerprint([target(initial, node), args]);
    const operation = evidence?.operationId === undefined ? 'action:' + identity : 'id:' + evidence.operationId;
    // Grant replacement and a changed payload cannot erase a possibly delivered edit.
    const fence = fingerprint(typeof ref === 'string' ? ['control', place(ref)] : ['launch', args]);
    let attempted = false;
    busy = true;
    clearTimeout(timer);
    let receipt: Awaited<ReturnType<ComputerControlReview['commit']>> | undefined;
    const write = async (): ReturnType<ComputerControlReview['commit']> => {
      if (closed || signal.aborted || intent.aborted || !options.active()) return replan();
      const previous = operations?.receipts.get(operation);
      if (previous)
        return previous.identity === identity ? { ...previous.result } : invalid('Operation identity changed.');
      if (!current() || (dispatched && !engine.receipt(id)) || evidence?.reserve?.() === false) return replan();
      if (!(await validate()) || !current() || (evidenceCurrent && !evidenceCurrent())) return replan();
      if (kind === 'key_press') {
        if (!matchesDesktopKey(desktopKeyTarget(latest), { ...action, snapshotId: latest.snapshotId }))
          return replan('The key target changed before dispatch. Recheck the front window, focus and field value.');
      }
      // A competing form edit also invalidates an otherwise unchanged Submit button.
      if (
        typeof ref === 'string' &&
        (drifted('window:' + region(ref)) ||
          (edited &&
            fields.some(
              (field) =>
                (!base.has('window:' + region(ref)) ||
                  !base.has('window:' + region(field.ref)) ||
                  region(field.ref) === region(ref)) &&
                (!expected || field.ref !== ref) &&
                drifted('value:' + field.ref),
            )))
      )
        return replan();
      const proof = operations?.unresolved.get(fence);
      if (proof !== undefined) {
        const field = findField(node, latest);
        if (
          !proof ||
          options.nativeValueCheck ||
          !field ||
          field.value === undefined ||
          proof !== fingerprint([target(latest, field), field.value])
        )
          return unknown;
        operations?.unresolved.delete(fence);
      }
      const decision = engine.begin({ id, actor, base, intent: 0, reads, writes, expected }, 0);
      if (decision === 'satisfied')
        return { disposition: 'satisfied', text: 'The requested value is already present.', screen: retain() };
      if (decision === 'duplicate')
        return {
          failed: true,
          disposition: 'duplicate',
          text: 'This action was already dispatched. Check its effect on the current screen instead of sending it again.',
        };
      if (decision !== 'ready') return replan();
      if (kind !== 'launch') action.snapshotId = latest.snapshotId;
      let result: ComputerControlResult | undefined;
      let dispatchError: unknown;
      if (!current() || evidence?.dispatch?.() === false || !current()) {
        engine.settle(id, 'rejected');
        return replan();
      }
      attempted = true;
      try {
        result = await options.dispatch(action, current);
      } catch (error) {
        // A transport exception is not a rejection. Fence the possible write before reporting it.
        dispatchError = error;
      }
      const after = options.readRevision();
      if (result?.failed && after === revision) {
        engine.settle(id, 'rejected');
        return current()
          ? invalid(result.text.trim() || 'Desktop rejected the action. Check the current access and target.')
          : replan();
      }
      if (result?.failed && after === revision + 1 && options.staleRevision?.() === after) {
        // Typed pre-execution rejection. The sample from before Desktop refused is obsolete.
        engine.settle(id, 'rejected');
        // Re-read the form first; a concurrent edit is different from a moved or missing target.
        revision = after;
        if (current()) await read();
        return replan('Desktop rejected an out-of-date target before execution. Locate the control on a fresh screen.');
      }
      // Consume competing observations even for unchanged pixels or a lost receipt.
      writerRevision = ++desktopWriter.revision;
      dispatched = true;
      revision++;
      if (!result) warnFailure('Desktop did not return an action receipt.', dispatchError);
      const unresolved = (screen?: ComputerControlScreen) => {
        uncertain = true;
        engine.settle(id, 'unknown');
        const text = result?.failed
          ? result.text.trim() || unknown.text
          : result && expected
            ? 'Desktop accepted the edit, but the same field and intended value could not be verified.'
            : unknown.text;
        return { disposition: 'unknown' as const, text, screen };
      };
      if (result && !result.failed && (!expected || options.nativeValueCheck)) {
        engine.settle(id, 'confirmed');
        return result;
      }
      // A missing receipt or a late AX update calls for observation only, never another mutation.
      // Native background values are masked, so an unconfirmed one cannot be inferred from a read.
      if (!current()) return unresolved();
      await read();
      if (expected && !options.nativeValueCheck) {
        const before = initial.elements.find((node) => node.ref === ref);
        const target = () => findField(before, latest);
        const identityMatches = () =>
          current() &&
          latest.runId === initial.runId &&
          latest.targetGeneration === initial.targetGeneration &&
          latest.bundleId === initial.bundleId &&
          latest.windowTitle === initial.windowTitle &&
          !!target() &&
          // Gaining focus is an ordinary effect of an edit. Losing it can mean another recipient.
          (before?.focused !== true || target()?.focused === true) &&
          !fields.some(
            (field) => field.ref !== ref && observed.has('value:' + field.ref) && drifted('value:' + field.ref),
          );
        const value = () => target()?.value;
        // Allow one settling read only when the original value is still present. Never wait out a conflicting edit.
        if (identityMatches() && value() === initial.elements.find((node) => node.ref === ref)?.value) await read();
        if (identityMatches() && value() === desired) {
          engine.settle(id, 'confirmed');
          return result && !result.failed
            ? { ...result, screen: retain() }
            : {
                disposition: 'satisfied',
                text: 'The requested value is visible after checking.',
                screen: retain(),
              };
        }
      }
      return unresolved(retain());
    };
    try {
      // Drain polling outside the permit. Cancellation may abandon the queue, but must
      // not release a running native write before its promise and receipt settle.
      await reading;
      const wait = AbortSignal.any([intent, signal, lifetime.signal]);
      const commit = computerIo(async () => {
        try {
          receipt = await write();
          return receipt;
        } finally {
          if (operations && (attempted || receipt?.disposition === 'satisfied')) {
            const { text, failed, disposition } = receipt ?? { ...unknown, failed: undefined };
            if (disposition === 'unknown')
              operations.unresolved.set(
                fence,
                desired === undefined || options.nativeValueCheck
                  ? null
                  : fingerprint([target(initial, node), desired]),
              );
            // Never reissue a stale observation, image or audio to a joining review.
            operations.receipts.set(operation, { identity, result: { text, failed, disposition } });
          }
        }
      });
      const program = desktopWriter.permit.withPermits(1)(Effect.uninterruptible(commit));
      return await runComputer(options.invocation, program, wait);
    } catch (error) {
      warnFailure('Could not complete the desktop action review.', error);
      // Effect can report interruption even when the native operation returned a receipt.
      return receipt ?? (dispatched ? unknown : replan());
    } finally {
      busy = false;
      schedule();
    }
  }
  return {
    onSample(observe) {
      sample = observe;
      return () => {
        if (sample === observe) sample = undefined;
      };
    },
    async current(screen) {
      const source = screen === undefined ? base : samples.get(screen);
      if (busy || !source) return false;
      busy = true;
      try {
        return (
          (await validate()) &&
          engine.check({ id: 'answer', actor, base: source, reads: ['answer'], writes: [], intent: 0 }, 0) === 'ready'
        );
      } finally {
        busy = false;
        schedule();
      }
    },
    commit: (input) => dispatchReviewed(input),
    commitCandidate,
    async close() {
      closed = true;
      sample = undefined;
      lifetime.abort();
      clearTimeout(timer);
      await reading;
    },
  };
}
