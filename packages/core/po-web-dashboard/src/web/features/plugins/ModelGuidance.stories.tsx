import { Panel } from '@agimon-ai/po-web-components';

import { storyTheme } from '../../components/Story.fixture';

export default { title: 'Plugins/ModelGuidance', tags: ['style-system', 'mockup'] };

// Configuration example from layers/platform/po-model-guidance/README.md.
export const RepositoryExample = {
  render: () => (
    <main
      style={storyTheme('light')}
      className="grid min-h-screen w-screen place-items-center bg-po-bg p-6 text-po-text"
    >
      <Panel className="w-full space-y-4 p-5">
        <h1 className="font-mono text-po-hi">.po/model-guidance.yaml</h1>
        <pre className="rounded-lg bg-po-bg p-4 text-sm">{`modelGuidance:
  claude-opus-5: |
    Keep the task focused. Never go off rails.
  gpt-6-astra: |
    Prefer fewer, larger tool batches.`}</pre>
      </Panel>
    </main>
  ),
};
