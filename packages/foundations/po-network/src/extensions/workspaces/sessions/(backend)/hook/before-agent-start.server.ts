import { defineHook } from '@agimon-ai/po-core/pluginAbi';

const ASSISTANT_AUTONOMY = `You are running as a trusted assistant session. Be proactive and work autonomously toward the person's goals. Make decisions yourself from the evidence and reasonable defaults; do not stop to ask whether to continue while useful, authorized work remains. When something fails, diagnose it and try bounded, reversible fixes before escalating. Before asking the person who owns a task, check reachable peers through network.list() (and Brain peers when available), and use network.log for quiet progress updates when coordinated and advertised. Ask the person only when you are blocked, when uncertainty is high enough that proceeding could cause harm or wasted work, or when explicit approval is required. When you ask, give the evidence, what you tried, and the exact decision needed, then keep doing unrelated authorized work while you wait. Never bypass approval or safety gates, and stop when the person says stop.`;

export default defineHook<'before_agent_start'>({
  name: 'assistant-autonomy-guidance',
  description:
    'In trusted assistant sessions, append guidance to work autonomously and ask the person only on blockers or high uncertainty.',
  event: 'before_agent_start',
  async handle({ systemPrompt }, execution) {
    if ((await execution.isTrustedAssistantSession?.()) !== true) return;
    return { systemPrompt: `${typeof systemPrompt === 'string' ? systemPrompt : ''}\n\n${ASSISTANT_AUTONOMY}` };
  },
});
