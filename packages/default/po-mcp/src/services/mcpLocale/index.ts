import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

/** The part of the plugin scope MCP services read person-facing strings through. */
export type McpLocaleScope = Pick<PoServerScopeService, 'resolve'>;

/**
 * Translates through `po/lang` in the person's locale, falling back to the English message when
 * no scope is given or neither service is bound. Both are read per call, since either may rebind.
 */
export function translateMcp(
  scope: McpLocaleScope | undefined,
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
): string {
  return (
    scope?.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars)
  );
}
