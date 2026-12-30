import { Dialog } from '@agimon-ai/po-web-components';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { ElegantCoordinatorRole } from './ElegantCoordinatorRole';

export default { title: 'Templates/Elegant/Coordinator role', component: Dialog, tags: ['style-system'] };

/** Role picker before reviewing the impact on the coordinator seat. */
export const Playground = {
  render: () => (
    <div style={storyTheme('light')} className="h-screen w-screen bg-po-bg">
      <ElegantCoordinatorRole
        name="Mira"
        coordinator
        assistant
        initialRole="session"
        style={storyTheme('light')}
        close={() => {}}
        review={() => {}}
      />
    </div>
  ),
};
