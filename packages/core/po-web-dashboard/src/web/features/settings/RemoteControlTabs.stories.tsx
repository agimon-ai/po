import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Input, SettingsPage, SettingsHeader, SettingsTitle, SettingsDescription } from '@agimon-ai/po-web-components';
import type { CSSProperties } from 'react';

import { RemoteControlTabs } from './RemoteControlTabs';

const meta = { title: 'Web/Remote control tabs', tags: ['style-system', 'mockup'] };

export default meta;
export const LocalHost = () => {
  return (
    <div
      style={themeCssVariables(builtinTheme('po-nord-dark')!) as CSSProperties}
      className="min-h-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>Remote control</SettingsTitle>
          <SettingsDescription>Reach this Po from your phone or another computer</SettingsDescription>
        </SettingsHeader>
        <RemoteControlTabs
          openDevices={false}
          request={async (_, init) =>
            Response.json({
              linked: true,
              enabled: typeof init?.body === 'string' ? JSON.parse(init.body).enabled : false,
            })
          }
        >
          <label>
            Hostname
            <Input aria-label="Hostname" defaultValue="example.org" />
          </label>
        </RemoteControlTabs>
      </SettingsPage>
    </div>
  );
};
