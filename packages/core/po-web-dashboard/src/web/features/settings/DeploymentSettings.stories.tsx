import { useEffect, useState } from 'react';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { setWebPluginHostPlatform } from '../../lib/pluginRegistry.ts';
import { DeploymentSettings } from './DeploymentSettings.tsx';
import { SettingsMenu } from './SettingsMenu.tsx';

function Page({ dark = false }: { dark?: boolean }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setWebPluginHostPlatform('desktop');
    setReady(true);
    return () => setWebPluginHostPlatform(undefined);
  }, []);
  if (!ready) return null;
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')} className="min-h-screen bg-po-bg">
      <StoryFrame path="/settings/deployment" className="flex min-h-screen flex-col bg-po-bg lg:flex-row">
        <SettingsMenu active="deployment" workspace="general" hosts={[{ id: 'local', name: 'This host' }]} />
        <div className="min-w-0 flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8 lg:py-10">
          <DeploymentSettings />
        </div>
      </StoryFrame>
    </div>
  );
}

const meta = { title: 'Web/DeploymentSettings', component: DeploymentSettings, tags: ['style-system', 'mockup'] };
export default meta;

export const Playground = { render: () => <Page /> };
export const Dark = { render: () => <Page dark /> };
