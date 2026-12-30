import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { type ComponentProps, useLayoutEffect, useState } from 'react';

import { SpaceTemplateDialogView } from './SpaceDialogs';
import { SpaceNewMenu } from './SpacePage';

export default { title: 'Space/From template', tags: ['style-system', 'web', 'mockup'] };

const CATALOG = {
  writable: true,
  canManage: true,
  templates: [
    {
      set: 'documents',
      setLabel: 'Documents',
      name: 'report',
      description: 'A findings report.',
      variablesSchema: {
        required: ['title', 'question'],
        properties: {
          title: { type: 'string', title: 'Title', description: 'Report title; the file name is its kebab-case form' },
          question: { type: 'string', title: 'Question', description: 'The one question this report answers' },
        },
      },
    },
  ],
};

function TemplateStory({
  menu = false,
  ...overrides
}: Partial<ComponentProps<typeof SpaceTemplateDialogView>> & { menu?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme('po-one-light')!, document.documentElement);
  }, []);
  const [open, setOpen] = useState(!menu);
  const [values, setValues] = useState({ title: 'Q4 review', question: 'Why did Q4 renewals fall?' });
  const noop = () => undefined;
  return (
    <div className="min-h-screen bg-po-bg p-4">
      <div className="flex items-center justify-between text-po-hi">
        <strong>Team docs</strong>
        <SpaceNewMenu
          defaultOpen={menu}
          onNewFile={noop}
          onFromTemplate={() => setOpen(true)}
          onNewFolder={noop}
          onUpload={noop}
        />
      </div>
      {open ? (
        <SpaceTemplateDialogView
          spaceLabel="Team docs"
          hostLabel="this computer"
          catalog={CATALOG}
          selection={0}
          values={values}
          path="documents/q4-review.md"
          onSelect={noop}
          onRetry={noop}
          onOpen={noop}
          onCreate={noop}
          onOpenSettings={noop}
          onClose={() => setOpen(false)}
          onValue={(name, value) => setValues((prior) => ({ ...prior, [name]: value }))}
          {...overrides}
        />
      ) : null}
    </div>
  );
}

export const Playground = { render: () => <TemplateStory /> };
export const Menu = { render: () => <TemplateStory menu /> };
export const Dialog = { render: () => <TemplateStory /> };
export const Checking = { render: () => <TemplateStory checking path={undefined} /> };
export const Conflict = { render: () => <TemplateStory problem="exists" /> };
export const Changed = { render: () => <TemplateStory changed checking path={undefined} /> };
export const BecameReadOnly = { render: () => <TemplateStory problem="read-only" /> };
export const Empty = { render: () => <TemplateStory catalog={{ ...CATALOG, templates: [] }} /> };
export const EmptyTeammate = {
  render: () => <TemplateStory catalog={{ ...CATALOG, templates: [], canManage: false }} />,
};
export const LoadError = { render: () => <TemplateStory catalog={undefined} loadError /> };
export const Phone390 = {
  render: () => <TemplateStory />,
  parameters: {
    viewport: {
      defaultViewport: 'phone390',
      viewports: { phone390: { name: '390px phone', styles: { width: '390px', height: '844px' } } },
    },
  },
};
