import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { DESIGN_TOOL_NAME } from '../../../../../constants/designTool';
import { DesignToolCard } from './_components/DesignToolCard';

export default defineToolRenderer({ tools: [DESIGN_TOOL_NAME], message: DesignToolCard });
