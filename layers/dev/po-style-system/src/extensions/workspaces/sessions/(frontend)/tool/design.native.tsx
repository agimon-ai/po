import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { DESIGN_TOOL_NAME } from '../../../../../constants/designTool';
import { DesignToolCard } from './_components/DesignToolCard.native';

export default defineToolRenderer({ tools: [DESIGN_TOOL_NAME], message: DesignToolCard });
