import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { McpSavedServerDialog, McpSavedServerMenu, type McpSavedServerDialogProps } from './McpSavedServerMenu';

const management = {
  owner: 'repository' as const,
  canEdit: true,
  canRemove: true,
  revision: 'a'.repeat(64),
  kind: 'remote' as const,
  target: 'https://example.com/mcp',
};
function Target(props: Partial<McpSavedServerDialogProps>) {
  return (
    <div className="min-h-screen bg-po-bg">
      <McpSavedServerDialog
        action="edit"
        name="example"
        management={management}
        onClose={() => undefined}
        onSubmit={() => undefined}
        {...props}
      />
    </div>
  );
}
const meta = { title: 'Mcp/McpSavedServerMenu', component: McpSavedServerDialog, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const LocalEdit = { render: () => <Target management={{ ...management, kind: 'local', target: 'npx' }} /> };
export const Remove = { render: () => <Target action="remove" /> };
export const Pending = { render: () => <Target action="remove" pending /> };
export const StaleRevision = {
  render: () => <Target error="That saved server changed. Refresh settings before trying again." />,
};

/** All responses are local fixtures; no saved configuration is touched. */
function MenuFlowFixture() {
  const [revision, setRevision] = useState(management.revision);
  const [notice, setNotice] = useState('');
  const [request, setRequest] = useState('');
  return (
    <div className="min-h-screen bg-po-bg p-6">
      <McpSavedServerMenu
        name="example"
        management={{ ...management, revision }}
        repositoryId="fixture"
        requestWithStepUp={async (_url, init) => {
          if (typeof init?.body !== 'string') throw new Error('Expected a JSON fixture request.');
          const body = JSON.parse(init.body) as { revision: string };
          setRequest(init.body);
          return body.revision !== revision
            ? new Response(
                JSON.stringify({ error: 'That saved server changed. Refresh settings before trying again.' }),
                { status: 409 },
              )
            : new Response(
                JSON.stringify({
                  scope: 'repository',
                  name: 'example',
                  credentialsPreserved: true,
                  liveSessionsChanged: false,
                  syncRequired: true,
                  shadowedDefinition: 'none',
                }),
              );
        }}
        onChanged={(message) => setNotice(message)}
      />
      <Button data-testid="flow-revision" onClick={() => setRevision('b'.repeat(64))}>
        Simulate external edit
      </Button>
      <output data-testid="flow-request">{request}</output>
      <output data-testid="flow-notice">{notice}</output>
    </div>
  );
}
export const MenuFlow = { render: () => <MenuFlowFixture /> };
