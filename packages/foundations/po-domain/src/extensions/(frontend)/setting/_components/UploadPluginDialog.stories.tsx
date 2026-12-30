import { domainsFixture, fieldNotesFixture } from './domainSettings.fixture';
import { UploadPluginDialog, type UploadPluginStep } from './UploadPluginDialog';

const noop = () => undefined;

function Story({ step }: { step: UploadPluginStep }) {
  return (
    <div className="min-h-screen w-screen bg-po-bg">
      <UploadPluginDialog
        open
        step={step}
        domains={domainsFixture}
        onOpenChange={noop}
        onFile={noop}
        onToggleDomain={noop}
        onNewDomainChange={noop}
        onChooseAgain={noop}
        onSubmit={noop}
      />
    </div>
  );
}

const meta = {
  title: 'Domain/Settings/UploadPluginDialog',
  component: UploadPluginDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = { render: () => <Story step={{ kind: 'choose' }} /> };

export const Reading = { render: () => <Story step={{ kind: 'reading', fileName: 'field-notes-0.3.0.zip' }} /> };

export const Preview = {
  render: () => (
    <Story
      step={{
        kind: 'preview',
        fileName: 'field-notes-0.3.0.zip',
        plugin: fieldNotesFixture,
        selected: ['research'],
        newDomain: '',
        destination: '~/.po/plugins/field-notes',
      }}
    />
  ),
};

export const NewDomainTaken = {
  render: () => (
    <Story
      step={{
        kind: 'preview',
        fileName: 'field-notes-0.3.0.zip',
        plugin: fieldNotesFixture,
        selected: [],
        newDomain: 'coding',
        newDomainError: 'A domain named coding already exists. Check it above instead.',
        destination: '~/.po/plugins/field-notes',
      }}
    />
  ),
};

export const NotAPlugin = {
  render: () => (
    <Story
      step={{
        kind: 'invalid',
        fileName: 'meeting-notes.zip',
        reason:
          'Po looks for a plugin.json inside .codex-plugin, .claude-plugin or .cursor-plugin at the top of the archive, and found none.',
      }}
    />
  ),
};
