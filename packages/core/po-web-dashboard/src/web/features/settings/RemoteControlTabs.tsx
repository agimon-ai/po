import { useT } from '@agimon-ai/po-core/web';
import {
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { useEffect, useState, type ReactNode } from 'react';

import { BrowserEnrollment } from './BrowserEnrollment';
import { ClientDevices } from './ClientDevices';

const path = '/api/remote/cloud-launch';
const trigger = 'h-8 rounded-md px-3 text-po-hi data-[state=active]:font-medium';
type Launch = { linked: boolean; enabled: boolean };
type RequestHost = (path: string, init?: RequestInit) => Promise<Response>;

export function RemoteControlTabs({
  children,
  request,
  openDevices,
}: {
  children: ReactNode;
  request: RequestHost;
  openDevices: boolean;
}) {
  const t = useT();
  const [launch, setLaunch] = useState<Launch>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    void request(path, { cache: 'no-store' })
      .then(async (response) => {
        const data = response.ok ? await response.json() : null;
        if (active && typeof data?.linked === 'boolean' && typeof data.enabled === 'boolean') setLaunch(data);
      })
      .catch(() => {
        /* Unavailable outside the host listener. */
      });
    return () => {
      active = false;
    };
  }, [request, revision]);
  async function save(enabled: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      const response = await request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = response.ok ? await response.json() : null;
      if (data?.enabled !== enabled || typeof data.linked !== 'boolean') setFailed(true);
      else setLaunch(data);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const title = t('webDashboard.settings.remote.launch', 'Allow Po Cloud to start sessions on this computer');
  return (
    <Tabs defaultValue={openDevices ? 'devices' : 'connection'} className="flex min-w-0 flex-col gap-6">
      <TabsList aria-label={t('webDashboard.settings.remote.tabs', 'Remote control')} className="gap-2 self-start">
        <TabsTrigger value="connection" className={trigger}>
          {t('webDashboard.settings.remote.connection', 'Connection')}
        </TabsTrigger>
        <TabsTrigger value="devices" className={trigger}>
          {t('webDashboard.settings.remote.devices', 'Devices')}
        </TabsTrigger>
        {launch && (
          <TabsTrigger onClick={() => refresh((n) => n + 1)} value="cloud" className={trigger}>
            {t('webDashboard.settings.remote.cloud', 'Po Cloud')}
          </TabsTrigger>
        )}
      </TabsList>
      <TabsContent value="connection" forceMount className="flex flex-col gap-8 data-[state=inactive]:hidden">
        {children}
      </TabsContent>
      <TabsContent value="devices">
        <ClientDevices />
      </TabsContent>
      {launch && (
        <TabsContent value="cloud">
          <SettingsCard>
            <SettingsRow>
              <SettingsRowText>
                <SettingsRowTitle>{title}</SettingsRowTitle>
                <SettingsRowDescription>
                  {launch.linked ? (
                    t(
                      'webDashboard.settings.remote.permissions',
                      'Your Cloud sessions still need workspace permissions and approval. Turning this off does not stop running sessions.',
                    )
                  ) : (
                    <BrowserEnrollment key={revision} linked={() => refresh((n) => n + 1)} />
                  )}
                </SettingsRowDescription>
                {launch.linked && (
                  <BrowserEnrollment key={revision} approvalOnly linked={() => refresh((n) => n + 1)} />
                )}
                {failed && (
                  <p role="alert">
                    {t(
                      'webDashboard.settings.remote.failed',
                      'Could not confirm the change. Reload Settings to check.',
                    )}
                  </p>
                )}
              </SettingsRowText>
              <Switch
                aria-label={title}
                checked={launch.enabled}
                disabled={busy || !launch.linked}
                onCheckedChange={save}
              />
            </SettingsRow>
          </SettingsCard>
        </TabsContent>
      )}
    </Tabs>
  );
}
