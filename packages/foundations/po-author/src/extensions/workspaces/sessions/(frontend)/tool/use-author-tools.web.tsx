import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { UseAuthorToolsToolCard } from './_components/UseAuthorToolsToolCard';

export default defineToolRenderer({ tools: ['use_author_tools'], message: UseAuthorToolsToolCard });
