import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { GrepToolMessage } from './_components/GrepToolMessage';

/**
 * The grep tool's timeline card, the web half of the TUI's renderCall and
 * renderResult for hashline searches. The filename binds it to the tool.
 */
export default defineToolRenderer({ message: GrepToolMessage });
