import type { OnboardingContribution } from '../types/webPlugin';

/** Validate without executing plugin code. A bad setup contribution never costs the plugin its other features. */
export function parseOnboarding(value: unknown): OnboardingContribution | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const component = candidate.component;
  const isComponent =
    typeof component === 'function' ||
    (typeof component === 'object' &&
      component !== null &&
      '$$typeof' in component &&
      (component.$$typeof === Symbol.for('react.memo') || component.$$typeof === Symbol.for('react.forward_ref')));
  if (
    typeof candidate.id !== 'string' ||
    candidate.id.length > 160 ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(candidate.id) ||
    typeof candidate.status !== 'function' ||
    !isComponent ||
    (candidate.activation !== undefined &&
      candidate.activation !== 'before-setup' &&
      candidate.activation !== 'after-setup')
  )
    return undefined;
  return { ...candidate, activation: candidate.activation ?? 'before-setup' } as unknown as OnboardingContribution;
}
