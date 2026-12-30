import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { DescribeAuthorToolsToolCard } from './_components/DescribeAuthorToolsToolCard';

export default defineToolRenderer({ tools: ['describe_author_tools'], message: DescribeAuthorToolsToolCard });
