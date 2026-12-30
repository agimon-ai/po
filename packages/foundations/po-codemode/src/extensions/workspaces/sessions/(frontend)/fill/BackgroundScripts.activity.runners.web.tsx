import { defineFill } from '@agimon-ai/po-core/web';

import { BackgroundScriptsSection } from './_components/BackgroundScriptsSection';

// Before the runners' own fill (default order 1000) so live scripts sit above collapsed shell failures.
export default defineFill({ order: 950, component: BackgroundScriptsSection });
