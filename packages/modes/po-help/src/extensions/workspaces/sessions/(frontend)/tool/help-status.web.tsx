import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { HelpStatusCard } from './_components/HelpStatusCard';

export default defineToolRenderer({ tools: ['help_status', 'diagnose_setup'], message: HelpStatusCard });
