import { defineFill, useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';

import { openBrainTab } from '../../../../(frontend)/fill/_components/BrainPage';

/** Opens the session's Brain tab on the Prompt view; the System prompt row keeps its own detail dialog. */
function PromptMapLauncher(props: WebPluginSlotProps) {
  const t = useT();
  if (!props.sessionId) return null;
  return (
    <Button variant="outline" size="xs" data-testid="context-prompt-map" onClick={() => openBrainTab(props, 'prompt')}>
      {t('help.brain.promptMap', 'Prompt map')}
    </Button>
  );
}

export default defineFill({ id: 'prompt-map', component: PromptMapLauncher });
