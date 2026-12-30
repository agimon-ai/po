import { defineFill } from '@agimon-ai/po-core/native';

import { BackgroundScriptsSection } from './_components/BackgroundScriptsSection.native';

// Before the runners' own fill (default order 1000) so live scripts sit above collapsed shell failures.
export default defineFill({
  slot: 'activity.runners',
  id: 'background-scripts',
  order: 950,
  component: BackgroundScriptsSection,
});
