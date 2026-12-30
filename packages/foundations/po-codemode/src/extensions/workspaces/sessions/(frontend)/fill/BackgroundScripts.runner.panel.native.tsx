import { defineFill } from '@agimon-ai/po-core/native';

import { ScriptsPanelSection } from './_components/ScriptsPanelSection.native';

export default defineFill({
  slot: 'runner.panel',
  id: 'background-scripts-panel',
  component: ScriptsPanelSection,
});
