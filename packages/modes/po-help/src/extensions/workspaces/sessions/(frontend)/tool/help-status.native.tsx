import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { HelpStatusCard } from './_components/HelpStatusCard.native';

export default defineToolRenderer({ tools: ['help_status', 'diagnose_setup'], message: HelpStatusCard });
