import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';

import type { DesktopInput } from '../../schemas/fastComputerUse';
import { kindWrites, windowOf } from './hands';

const YES =
  /\b(?:yes|yeah|yep|yup|sure|ok|okay|absolutely|of course|correct|confirm(?:ed)?|do it|go ahead|go for it|please do|press it)\b/giu;
const POLITE = /\b(?:please|mate|hey|well|now|thanks|thank you|that['’]?s (?:fine|right|good|it))\b/giu;

/** Only an unqualified answer can satisfy a pending question. */
export const saysYes = (words: string): boolean => {
  const rest = words.replace(YES, ' ');
  return rest !== words && !/[?\p{L}\p{N}]/u.test(rest.replace(POLITE, ' '));
};

export interface FinalStep {
  readonly label: string;
  readonly window: string;
  readonly operation: string;
  readonly scope: number;
}

/** Compare host data locally, never persist or expose a confirmation key. */
export function confirmation(
  screen: ComputerControlScreen,
  input: DesktopInput,
  node: ComputerControlScreen['elements'][number],
  scope: number,
): FinalStep {
  // A yes to typing here is for this field. The model may word the same text another way, and sending it asks again.
  const writes = kindWrites(input.kind);
  return Object.freeze({
    label: node.label ?? '',
    window: windowOf(node, screen),
    scope,
    operation: JSON.stringify([
      screen.runId,
      screen.targetGeneration,
      screen.bundleId,
      screen.windowTitle,
      node.ref,
      node.role,
      node.value,
      writes ? 'write' : input.kind,
      input.action,
      input.key,
      writes ? undefined : input.text,
      input.direction,
      input.amount,
    ]),
  });
}

/** One explicit personal answer, one operation under the same session and target. */
export class Leave {
  #asked?: FinalStep;
  #given?: FinalStep;

  clear(): void {
    this.#asked = undefined;
    this.#given = undefined;
  }

  ask(step: FinalStep): void {
    this.clear();
    this.#asked = { ...step };
  }

  /** The person still has to answer. */
  get asking(): boolean {
    return !!this.#asked;
  }

  heard(words: string): boolean {
    const asked = this.#asked;
    this.clear();
    if (!asked || !saysYes(words)) return false;
    this.#given = asked;
    return true;
  }

  allows(step: FinalStep): boolean {
    const given = this.#given;
    return (
      !!given &&
      given.scope === step.scope &&
      given.operation === step.operation &&
      given.label === step.label &&
      given.window === step.window
    );
  }

  take(step: FinalStep): boolean {
    if (!this.allows(step)) return false;
    this.clear();
    return true;
  }
}

/** Private to one Fast instance. A service or route replacement retires all old authorizations. */
export class Authority {
  epoch = 0;
  stopEpoch = 0;
  held = false;
  readonly leave = new Leave();

  invalidate(stop = false): void {
    this.epoch++;
    this.leave.clear();
    if (stop) {
      this.stopEpoch++;
      this.held = true;
    }
  }
}
