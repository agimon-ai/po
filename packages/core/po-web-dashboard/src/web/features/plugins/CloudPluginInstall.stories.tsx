import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { CloudPluginInstallDialog } from './CloudPluginInstallDialog';
import { themeStyle, useDocumentTheme } from './plugins.fixture';

/** Target only. No installation, API requests, permission grants, or production state. */
function CloudPluginInstallTarget({ dark = true }: { dark?: boolean }) {
  const [open, setOpen] = useState(true);
  const scheme = dark ? 'dark' : 'light';
  useDocumentTheme(scheme);
  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text" style={themeStyle(scheme)}>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Review plugin installation
      </Button>
      {open ? (
        <CloudPluginInstallDialog
          name="Po Feedback"
          version="1.0.0"
          publisher="Agimon"
          organization="Acme Studio"
          description="Adds questions and choices so Po can ask people for feedback."
          onClose={() => setOpen(false)}
          onInstall={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}

const meta = {
  title: 'Web/Plugins/Cloud plugin install',
  component: CloudPluginInstallTarget,
  tags: ['style-system', 'web'],
};
export default meta;
export const Playground = { render: () => <CloudPluginInstallTarget /> };
export const Light = { render: () => <CloudPluginInstallTarget dark={false} /> };
export const Narrow = { render: () => <CloudPluginInstallTarget /> };
