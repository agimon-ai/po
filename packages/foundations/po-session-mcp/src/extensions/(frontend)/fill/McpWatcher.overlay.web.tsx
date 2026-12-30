import { defineFill } from '@agimon-ai/po-core/web';

import { SessionMcpWatcher } from '../_components/SessionMcp';

/** The overlay stays mounted for the focused session, so it is where MCP state is kept current. */
export default defineFill({ component: SessionMcpWatcher });
