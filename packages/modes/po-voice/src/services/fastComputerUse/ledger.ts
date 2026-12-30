import type { ComputerControlReview, ComputerControlScreen as Screen } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint, OperationLedger } from '@agimon-ai/po-reconcile';

import type { BoundOperation } from './catalog';
import { rootOf } from './hands';
import { controlTarget } from './nextActions';

type Desktop = Extract<BoundOperation, { kind: 'desktop' }>;
type Receipt = Awaited<ReturnType<ComputerControlReview['commit']>>;
type Action = Readonly<Record<string, unknown>>;
const edit = (kind: unknown) => kind === 'set_value' || kind === 'type';
function fence(screen: Screen, action: Action) {
  const node = screen.elements.find((node) => node.ref === action.elementRef);
  return fingerprint([
    screen.runId,
    screen.targetGeneration,
    screen.bundleId,
    node?.role,
    node?.label || action.elementRef,
    action.app,
    edit(action.kind) ? 'edit' : action.kind,
    action.key,
    action.action,
  ]);
}
interface Pending {
  readonly owner: string;
  readonly fence: string;
  readonly operationId: string;
  readonly target: string;
  readonly value?: string;
  readonly scope: string;
  readonly root?: string;
  readonly expected: string;
  readonly prior: boolean;
  readonly navigation: boolean;
}
const scope = (screen: Screen) => fingerprint([screen.runId, screen.targetGeneration, screen.bundleId]);
/** Never rebind an ambiguous initial window to a later, more convenient observation. */
function windowRoot(screen: Screen) {
  const windows = screen.elements.filter((node) => node.role === 'AXWindow');
  const front = windows.filter((node) => node.front);
  if (front.length === 1) return rootOf(front[0]!.ref);
  if (windows.length) return windows.length === 1 ? rootOf(windows[0]!.ref) : undefined;
  const roots = new Set(screen.elements.map((node) => rootOf(node.ref)));
  return roots.size === 1 ? roots.values().next().value : undefined;
}
export function originalTarget(screen: Screen) {
  const root = windowRoot(screen);
  return screen.runId && screen.targetGeneration && root ? fingerprint([scope(screen), root]) : '';
}
const shows = (screen: Screen, expected: string, root?: string) =>
  screen.elements.some(
    (node) =>
      !node.secure &&
      (!root || rootOf(node.ref) === root) &&
      node.label === expected &&
      !node.actions?.length &&
      !node.nativeActions?.length &&
      ['AXStaticText', 'AXHeading', 'AXWindow', 'AXStatusBar'].includes(node.role ?? ''),
  );

/** Settles outside the decision lifetime. Receipts contain no reusable authority. */
export class Operations extends OperationLedger<Receipt> {
  readonly #checks = new Map<string, Pending>();
  snapshot() {
    const checks = [...this.#checks.values()];
    const blocked = new Set(
      checks
        .filter(
          (check) =>
            this.status(check.operationId)?.delivery === 'unknown' || !this.status(check.operationId)?.delivery,
        )
        .map((check) => check.fence),
    );
    return (screen: Screen, action: Action) => blocked.has(fence(screen, action));
  }
  get unresolved() {
    return [...this.#checks.keys()].some((id) => this.status(id)?.delivery === 'unknown');
  }
  pending(owner: string) {
    return [...this.#checks.values()]
      .filter((check) => check.owner === owner)
      .map(({ operationId, navigation }) => ({
        operationId,
        navigation,
        delivery: this.status(operationId)?.delivery ?? 'pending',
      }));
  }
  /** Only a positive observation of the requested result on the original target retires its verification obligation. */
  observe(screen: Screen, owner: string, verifiedOperation?: () => void) {
    if (screen.truncated) return false;
    let verified = false;
    for (const [id, check] of this.#checks) {
      if (!this.status(id)?.delivery || scope(screen) !== check.scope) continue;
      if (this.status(id)?.delivery === 'sent') this.retireDelivery(id);
      const matches = screen.elements.filter((node) => !node.secure && controlTarget(screen, node) === check.target);
      const confirmed = check.value
        ? matches.length === 1 &&
          matches[0]!.value !== undefined &&
          matches[0]!.value.length < 2048 &&
          fingerprint(matches[0]!.value) === check.value
        : !check.prior && !!check.root && shows(screen, check.expected, check.root);
      if (!confirmed) continue;
      this.verify(id);
      verifiedOperation?.();
      this.#checks.delete(id);
      if (check.owner === owner) verified = true;
    }
    return verified;
  }
  async commit(
    id: string,
    owner: string,
    screen: Screen,
    operation: Desktop,
    review: NonNullable<ComputerControlReview['commitCandidate']>,
    evidence: { readonly screen?: Screen },
    active: () => boolean,
    failed: () => void,
    checkpoint?: () => void,
    stage?: (value: 'reserved' | 'dispatched' | 'settled' | 'verified') => void,
  ) {
    const { action } = operation;
    const node = screen.elements.find((node) => node.ref === action.elementRef);
    const key = fence(screen, action);
    const root = node && rootOf(node.ref);
    const value = edit(action.kind) ? fingerprint(action.value ?? action.text) : undefined;
    const navigation =
      action.kind === 'press' || action.kind === 'perform' || action.kind === 'launch' || action.kind === 'key_press';
    let op: string | undefined;
    let join: Promise<Receipt> | undefined;
    const reserve = () => {
      if (!active() || op || join) return false;
      const { snapshotId: _snapshot, ...effect } = action;
      const handle = this.reserve(id, fingerprint(effect), key);
      if (handle.kind === 'withheld') return false;
      if (handle.kind === 'joined') {
        join = handle.result;
        return false;
      }
      op = handle.operationId;
      this.#checks.set(op, {
        owner,
        fence: key,
        operationId: op,
        target: controlTarget(screen, node),
        value,
        scope: scope(screen),
        root,
        expected: operation.expect,
        prior: shows(screen, operation.expect, root),
        navigation,
      });
      checkpoint?.();
      stage?.('reserved');
      return true;
    };
    const dispatch = () => {
      if (!op || !active() || !this.dispatch(op)) return false;
      stage?.('dispatched');
      return true;
    };
    let result: Receipt;
    try {
      result = await review(action, { ...evidence, operationId: id, reserve, dispatch });
    } catch {
      failed();
      result = { failed: true, disposition: 'unknown', text: 'The Mac did not confirm delivery.' };
    }
    if (join) return join;
    if (!op) {
      this.reject(id, active() ? 'withheld' : 'cancelled_before_dispatch');
      return result;
    }
    const delivery =
      result.disposition === 'unknown' || (!result.disposition && result.failed)
        ? 'unknown'
        : result.disposition === 'satisfied'
          ? 'satisfied'
          : result.disposition
            ? 'unsent'
            : 'sent';
    this.settle(op, delivery, {
      text: 'Joined an existing operation.',
      disposition: result.disposition,
      failed: result.failed,
    });
    stage?.('settled');
    if (delivery !== 'unknown') {
      if (delivery === 'satisfied' && this.verify(op)) stage?.('verified');
      if (delivery !== 'sent' || (!navigation && !value)) this.#checks.delete(op);
    }
    return result;
  }
}
