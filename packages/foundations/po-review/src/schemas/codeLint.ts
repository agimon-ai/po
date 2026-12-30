import { defineServerQuery } from '@agimon-ai/po-core/serverPlugin';

/**
 * Answered `true` in a session by the package that enforces architectural code lint, such as `@agimon-ai/po-lint`.
 * Review asks it to tell a workspace with code-lint keys that no provider is loaded.
 */
export const PO_CODE_LINT_PROVIDER_QUERY = defineServerQuery<void, true>('po/review/code-lint-provider');
