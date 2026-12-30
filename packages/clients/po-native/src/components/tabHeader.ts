import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { createContext } from 'react';

/** The tab screen's top-bar setter, for host views drawn inside a tab panel. Absent on other screens. */
export const TabHeaderContext = createContext<WebPluginSlotProps['setTabHeader']>(undefined);
