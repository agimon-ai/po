import type { NativeTemplateContribution } from '../types/nativeTemplate';
import type { WebTemplateContribution } from '../types/template';

const TEMPLATE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** A function component, or a memo/forwardRef wrapper around one. */
function isComponent(value: unknown): boolean {
  if (typeof value === 'function') return true;
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    (value.$$typeof === Symbol.for('react.memo') || value.$$typeof === Symbol.for('react.forward_ref'))
  );
}

function hasTemplateIdentity(candidate: Record<string, unknown>): boolean {
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length <= 160 &&
    TEMPLATE_ID.test(candidate.id) &&
    typeof candidate.label === 'string' &&
    candidate.label.trim() !== '' &&
    typeof candidate.description === 'string'
  );
}

/** Check separately from loading so one incompatible app does not break the catalog. A v2 app expects rail remote state. */
export function parseWebTemplate(value: unknown): WebTemplateContribution | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!hasTemplateIdentity(candidate) || candidate.contractVersion !== 3 || !isComponent(candidate.app))
    return undefined;
  if (candidate.graphics !== undefined && candidate.graphics !== 'webgl2-v1') return undefined;
  // Bad optional presentation metadata never disables the layout itself.
  if (
    (candidate.preview !== undefined && !isComponent(candidate.preview)) ||
    (candidate.translateCopy !== undefined && typeof candidate.translateCopy !== 'function')
  ) {
    const { preview, translateCopy, ...rest } = candidate;
    return {
      ...rest,
      ...(isComponent(preview) ? { preview } : {}),
      ...(typeof translateCopy === 'function' ? { translateCopy } : {}),
    } as unknown as WebTemplateContribution;
  }
  return candidate as unknown as WebTemplateContribution;
}

/** Screens this app version draws from a template. A newer template's other screens are ignored, not fatal. */
const NATIVE_TEMPLATE_SCREENS = ['sessions', 'session'] as const;

/**
 * A v2 native template must provide every known screen as a component, so the phone never pairs one
 * template's list with another's conversation. v1 is refused: an older computer's layouts give way to
 * the phone's bundled ones.
 */
export function parseNativeTemplate(value: unknown): NativeTemplateContribution | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!hasTemplateIdentity(candidate) || candidate.contractVersion !== 2) return undefined;
  if (candidate.translateCopy !== undefined && typeof candidate.translateCopy !== 'function') return undefined;
  const screens = candidate.screens;
  if (typeof screens !== 'object' || screens === null) return undefined;
  if (!NATIVE_TEMPLATE_SCREENS.every((name) => isComponent((screens as Record<string, unknown>)[name])))
    return undefined;
  const optional = (screens as Record<string, unknown>).childConversation;
  if (optional !== undefined && !isComponent(optional)) {
    const { childConversation: _invalid, ...compatible } = screens as Record<string, unknown>;
    return { ...candidate, screens: compatible } as unknown as NativeTemplateContribution;
  }
  return candidate as unknown as NativeTemplateContribution;
}
