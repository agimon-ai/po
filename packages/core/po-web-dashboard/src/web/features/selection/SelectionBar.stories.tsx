import { Popover, PopoverAnchor } from '@agimon-ai/po-web-components';

import { StoryFrame, seedStorySession } from '../../components/Story.fixture.tsx';
import { ModelPopup, SelectionBar } from './SelectionBar.tsx';

const meta = { title: 'Web/SelectionBar', component: SelectionBar, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = {
  render: () => {
    // The bar hides for a session the reader cannot steer.
    seedStorySession({ statuses: { 'po-preset': 'copilot' } }, { canInteract: true });
    return (
      <StoryFrame>
        <SelectionBar />
      </StoryFrame>
    );
  },
};

export const FastPicker = {
  render: () => (
    <StoryFrame>
      <Popover open>
        <PopoverAnchor>
          <span>Model picker</span>
        </PopoverAnchor>
        <ModelPopup
          agent={{
            provider: 'openai-codex',
            model: 'gpt-5.4',
            thinkingLevel: 'high',
            sessionId: 'story',
            sessionName: '',
            messageCount: 0,
            isStreaming: false,
          }}
          models={[]}
          levels={['off', 'high']}
          onClose={() => undefined}
        />
      </Popover>
    </StoryFrame>
  ),
};

export const SharedModels = {
  render: () => (
    <StoryFrame>
      <Popover open>
        <PopoverAnchor>
          <span>Model picker</span>
        </PopoverAnchor>
        <ModelPopup
          agent={null}
          models={[
            { provider: 'shared-studio-openai', id: 'gpt-5.4', name: 'Studio · OpenAI · GPT-5.4', reasoning: true },
            {
              provider: 'shared-laptop-openai',
              id: 'gpt-5.4',
              name: 'Travel laptop · OpenAI · GPT-5.4',
              reasoning: true,
            },
          ]}
          levels={[]}
          onClose={() => undefined}
        />
      </Popover>
    </StoryFrame>
  ),
};

/** Approved long-label fixtures now use the production selector geometry. */
function BoundedSelectionTarget({ narrow = false, overflow = false }: { narrow?: boolean; overflow?: boolean }) {
  seedStorySession(
    {
      statuses: {
        'po-preset': '[copilot-with-a-very-long-session-mode-name]',
        'po-profile': 'A thoughtful profile with a much longer descriptive name',
        'po-domain': 'interface-design-and-development, image-generation-and-refinement, testing',
      },
      agent: {
        provider: 'openai-codex',
        model: 'a-model-with-an-especially-long-descriptive-name',
        thinkingLevel: 'high',
        sessionId: 'story-session',
        sessionName: '',
        messageCount: 0,
        isStreaming: false,
      },
    },
    { canInteract: true },
  );
  return (
    <StoryFrame className="min-h-screen bg-po-bg py-6">
      <div className={overflow ? 'w-60' : narrow ? 'w-80' : 'w-full'}>
        <SelectionBar />
      </div>
    </StoryFrame>
  );
}

export const LongLabels = { render: () => <BoundedSelectionTarget /> };
export const Narrow = { render: () => <BoundedSelectionTarget narrow /> };
export const Overflow = { render: () => <BoundedSelectionTarget overflow /> };

function BarTarget({ state }: { state: 'picked' | 'loading' | 'refused' }) {
  const model = 'openai-codex/gpt-5.4';
  seedStorySession(
    {
      statuses: { 'po-preset': '[copilot]' },
      agent: {
        provider: 'openai-codex',
        model: 'gpt-5.4',
        thinkingLevel: 'high',
        sessionId: 'story-session',
        sessionName: '',
        messageCount: 0,
        isStreaming: true,
      },
      ...(state === 'picked'
        ? {
            settingsSwitch: {
              id: 'example',
              phase: 'waiting',
              from: { preset: ['copilot'] },
              to: { preset: ['review'] },
              retryable: false,
            },
          }
        : {}),
      settingClient: {
        enabled: true,
        connected: true,
        intents: {},
        errors: state === 'refused' ? { thinking: 'This model does not support that thinking level.' } : {},
        pending: {},
        options: {},
        ...(state === 'loading' ? {} : { capabilities: { model, levels: ['off', 'high'], fast: true } }),
      },
    },
    { canInteract: true },
  );
  return (
    <StoryFrame>
      <SelectionBar />
    </StoryFrame>
  );
}
export const PickedPending = { render: () => <BarTarget state="picked" /> };
export const LevelsLoading = { render: () => <BarTarget state="loading" /> };
export const RefusedLevel = { render: () => <BarTarget state="refused" /> };
