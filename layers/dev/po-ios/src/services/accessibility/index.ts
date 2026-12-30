import { AMBIGUOUS_CANDIDATES } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import type { HelperElement, HelperFrame, HelperObservation } from '../simHelper/type';
import type { ElementQuery, ElementTarget, IosElement, IosSnapshot } from './type';

/** FNV-1a, 32 bits: a stable, dependency-free fingerprint, not a security hash. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

const hex = (value: number, digits: number) => value.toString(16).padStart(8, '0').slice(-digits);

export function elementFingerprint(element: Pick<HelperElement, 'role' | 'label' | 'id'>): string {
  return hex(fnv1a(`${element.role}\u0000${element.label ?? ''}\u0000${element.id ?? ''}`), 4);
}

export function toSnapshot(observation: HelperObservation): IosSnapshot {
  const elements = observation.elements.map(({ path, ...rest }) => ({
    ...rest,
    ref: `${path}#${elementFingerprint(rest)}`,
  }));
  const shape = elements
    .map(
      (element) =>
        `${element.ref}@${element.frame.x},${element.frame.y},${element.frame.width},${element.frame.height}:${element.value ?? ''}`,
    )
    .join('|');
  return {
    snapshotId: hex(fnv1a(shape), 8),
    screen: observation.screen,
    elements,
    truncated: observation.truncated,
  };
}

export function matchElements(elements: readonly IosElement[], query: ElementQuery): IosElement[] {
  const label = query.label?.toLowerCase();
  const role = query.role?.toLowerCase();
  return elements.filter(
    (element) =>
      (label === undefined || (element.label ?? '').toLowerCase().includes(label)) &&
      (role === undefined || element.role.toLowerCase() === role) &&
      (query.id === undefined || element.id === query.id),
  );
}

export function center(frame: HelperFrame): { x: number; y: number } {
  return { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) };
}

const describe = (element: IosElement) =>
  `${element.role}${element.label ? ` "${element.label}"` : ''}${element.id ? ` #${element.id}` : ''}`;

/**
 * Finds the element a target names in a fresh snapshot. A ref must still point at an element with the same
 * fingerprint, at its old path or, if the tree shifted, at exactly one other place.
 */
export function resolveTarget(snapshot: IosSnapshot, target: Exclude<ElementTarget, { x: number }>): IosElement {
  if ('ref' in target) {
    const fingerprint = target.ref.split('#')[1] ?? '';
    const samePath = snapshot.elements.find((element) => element.ref === target.ref);
    if (samePath !== undefined) return samePath;
    const moved = snapshot.elements.filter((element) => element.ref.endsWith(`#${fingerprint}`));
    if (moved.length === 1) return moved[0] as IosElement;
    throw new IosError({
      code: 'IOS_ELEMENT_STALE',
      reason: `Element ${target.ref} is no longer on screen. Call ios.observe() again and use a fresh ref.`,
    });
  }
  const matches = matchElements(snapshot.elements, target);
  if (matches.length === 0) {
    throw new IosError({
      code: 'IOS_NO_MATCH',
      reason: `No on-screen element matches ${JSON.stringify(target)}. Call ios.observe() to see what is there.`,
    });
  }
  if (target.nth !== undefined) {
    const chosen = matches[target.nth];
    if (chosen === undefined) {
      throw new IosError({
        code: 'IOS_NO_MATCH',
        reason: `Only ${String(matches.length)} elements match; nth ${String(target.nth)} is out of range.`,
      });
    }
    return chosen;
  }
  if (matches.length > 1) {
    const candidates = matches
      .slice(0, AMBIGUOUS_CANDIDATES)
      .map((element, index) => `nth ${String(index)}: ${describe(element)} (ref ${element.ref})`)
      .join('; ');
    throw new IosError({
      code: 'IOS_AMBIGUOUS',
      reason: `${String(matches.length)} elements match; pass nth, a ref, role or id. ${candidates}`,
    });
  }
  return matches[0] as IosElement;
}
