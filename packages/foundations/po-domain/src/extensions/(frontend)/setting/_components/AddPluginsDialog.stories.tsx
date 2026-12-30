import { AddPluginsDialog } from './AddPluginsDialog';
import { pluginsFixture } from './domainSettings.fixture';

const noop = () => undefined;

const meta = {
  title: 'Domain/Settings/AddPluginsDialog',
  component: AddPluginsDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** Adding to coding: figma is in design already, field-notes and linear are standalone. */
export const Playground = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <AddPluginsDialog
        open
        domain="coding"
        candidates={pluginsFixture.filter((plugin) => !plugin.domains.includes('coding'))}
        selected={['linear']}
        onOpenChange={noop}
        onToggle={noop}
        onSubmit={noop}
      />
    </div>
  ),
};

export const NothingToAdd = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <AddPluginsDialog
        open
        domain="coding"
        candidates={[]}
        selected={[]}
        onOpenChange={noop}
        onToggle={noop}
        onSubmit={noop}
      />
    </div>
  ),
};
