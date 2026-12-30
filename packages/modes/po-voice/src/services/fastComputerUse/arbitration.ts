import { desktopControlState, type ComputerControlScreen as Screen } from '@agimon-ai/po-core/liveDesktop';
import { fingerprint, Reconciler, type Observation } from '@agimon-ai/po-reconcile';

import type { BoundOperation } from './catalog';
import type { Answer, ReadSnapshot } from './reads';

/** Original samples are held privately, outside immutable reads. */
export interface Selection extends Answer {
  readonly selectionId?: string;
  readonly operation?: BoundOperation;
  readonly evidence: { readonly screen?: Screen; readonly refs?: string[] };
}

// Never transfer a short alias between observations. Include exact native refs,
// not just paths: a control can disappear and reappear under a new mark.
function resources(screen: Screen) {
  const values = new Map<string, string>();
  const controls: string[] = [];
  for (const node of screen.elements) {
    const hash = fingerprint([node.ref, desktopControlState(node)]);
    const key = 'ref:' + node.ref;
    if (values.has(key)) return;
    values.set(key, hash);
    if (node.actions?.length || node.front || node.focused || node.role === 'AXWindow') controls.push(hash);
  }
  const target = fingerprint([screen.runId, screen.targetGeneration, screen.bundleId, screen.windowTitle]);
  values.set('target', target);
  values.set('controls', fingerprint([target, screen.truncated, controls]));
  values.set('view', fingerprint([...values]));
  return values;
}

/** Version even the frames coalesced while busy, so observed ABA retires a draft.
 * The original reviewed frame owns all targets, not the detached samples. */
export class Arbitration {
  readonly #versions = new Reconciler();
  readonly initial: Observation;
  latest: Screen;
  base: Observation;
  constructor(readonly original: Screen) {
    this.latest = original;
    this.initial = this.base = this.#versions.observe(resources(original) ?? new Map());
  }
  observe(screen: Screen) {
    const previous = this.base;
    this.base = this.#versions.observe(resources(screen) ?? new Map());
    // Snapshot IDs do not matter. Exact native marks, scope and truncation do.
    if (previous.get('view') === this.base.get('view')) return false;
    this.latest = screen;
    return true;
  }

  versions() {
    return Object.fromEntries([...this.base].map(([key, version]) => [key, version.revision]));
  }
  valid(read: ReadSnapshot, operation?: BoundOperation) {
    const unchanged = (key: string) => this.initial.has(key) && this.initial.get(key) === this.base.get(key);
    // An action depends on its grant target and its own control. A clock or a new message elsewhere must not
    // discard it. An answer without an action speaks about the whole view it read.
    if (operation) return unchanged('target');
    return !!read.versions.view && this.base.get('view')?.revision === read.versions.view && unchanged('controls');
  }
  select(answer: Answer, evidence: Selection['evidence']): Selection | undefined {
    const { read, output } = answer;
    // The words alone say that a plan is needed. In a call the page can change with every one of them.
    if ('plan' in output) return { ...answer, evidence };
    if (!('action' in output)) return this.valid(read) ? { ...answer, evidence } : undefined;
    const operation = read.operation;
    if (!operation || !this.valid(read, operation)) return;
    if (operation.kind === 'desktop' && operation.input.ref) {
      const key = 'ref:' + operation.input.ref;
      if (!this.initial.has(key) || this.initial.get(key) !== this.base.get(key)) return;
    }
    return {
      ...answer,
      operation,
      evidence:
        operation.kind === 'desktop' && operation.input.ref
          ? { ...evidence, refs: [...(operation.region ?? [operation.input.ref])] }
          : evidence,
    };
  }
}
