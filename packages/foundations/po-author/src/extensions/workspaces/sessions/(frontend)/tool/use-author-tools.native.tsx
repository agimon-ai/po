import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { AuthorToolMessage } from './_components/AuthorToolMessage.native';

export default defineToolRenderer({ tools: ['use_author_tools'], message: AuthorToolMessage });
