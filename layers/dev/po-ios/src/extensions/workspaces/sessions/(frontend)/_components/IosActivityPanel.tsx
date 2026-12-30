import { useLocale, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import { iosActivityPending, shareIosBuild, useIosActivity } from '../_lib/iosActivityStore';
import {
  buildSize,
  canViewDevice,
  deviceDetail,
  deviceLabels,
  deviceTitle,
  formatDeviceLabel,
  inventoryError,
  shareFailureNotice,
} from '../_lib/iosViewModel';
import { IosActivityView } from './IosActivityView';
import { iosDeviceTab } from './IosDevicePanel';

export function iosActivityTab(): TransientTab {
  return { id: 'ios-activity', label: 'iOS', panel: IosActivityTabPanel };
}

function IosActivityTabPanel(props: WebPluginSlotProps) {
  return <IosActivityPanel {...props} variant="tab" />;
}

export function IosActivityPanel(props: WebPluginSlotProps & { variant?: 'tab' | 'card' }) {
  const t = useT();
  const locale = useLocale();
  const activity = useIosActivity(props.sessionId);
  const pending = activity === iosActivityPending;
  const build = pending ? undefined : activity.build;
  const buildKey = `${props.sessionId ?? ''}:${build?.id ?? ''}`;
  const [action, setAction] = useState<{ build: string; control: 'download' | 'copy' }>();
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error'; build: string }>();
  const mounted = useRef(true);
  const currentBuild = useRef(buildKey);
  currentBuild.current = buildKey;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setNotice((current) => (current && current.build !== buildKey ? undefined : current));
  }, [buildKey]);
  const busy = action && action.build === buildKey ? action.control : undefined;
  const artifactTab = build ? props.fileTabFor(`artifact:${build.artifactPath}`) : undefined;
  const devices = pending ? [] : activity.devices;
  const labels = deviceLabels(devices);
  const share = async (copy: boolean) => {
    if (!props.sessionId || !build || busy) return;
    const key = `${props.sessionId}:${build.id}`;
    setAction({ build: key, control: copy ? 'copy' : 'download' });
    setNotice((current) => (current?.build === key ? undefined : current));
    try {
      const reply = await shareIosBuild(props.sessionId, build.id);
      if (!mounted.current || currentBuild.current !== key) return;
      if (!reply.ok) {
        setNotice({ text: shareFailureNotice(reply.reason, !!artifactTab, t), tone: 'error', build: key });
        return;
      }
      if (copy) {
        try {
          await navigator.clipboard.writeText(reply.url);
        } catch {
          if (mounted.current && currentBuild.current === key) {
            setNotice({
              text: t('ios.ui.copyFailed', 'Could not copy the link. Use Download build instead.'),
              tone: 'error',
              build: key,
            });
          }
          return;
        }
        if (mounted.current && currentBuild.current === key) {
          setNotice({
            text: t(
              'ios.ui.downloadLinkCopiedAnyoneWithTheLink',
              'Download link copied. Anyone with the link can download for 10 minutes.',
            ),
            tone: 'info',
            build: key,
          });
        }
      } else {
        const anchor = document.createElement('a');
        anchor.href = reply.url;
        anchor.download = build.name;
        anchor.rel = 'noopener';
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      }
    } catch {
      if (mounted.current && currentBuild.current === key) {
        setNotice({ text: shareFailureNotice('unavailable', !!artifactTab, t), tone: 'error', build: key });
      }
    } finally {
      if (mounted.current) setAction((current) => (current?.build === key ? undefined : current));
    }
  };
  return (
    <IosActivityView
      variant={props.variant ?? 'card'}
      inventoryNote={
        pending
          ? t('ios.ui.checkingIos', 'Checking iOS on this host.')
          : (inventoryError(activity.error, t) ??
            (!activity.supported
              ? t('ios.ui.iOSIsUnavailableOnThisHost', 'iOS is unavailable on this host.')
              : undefined))
      }
      devices={devices.map((device) => {
        const label = labels.get(device.id) ?? { title: deviceTitle(device) };
        return {
          id: device.id,
          name: label.title,
          kind: device.kind,
          state: device.state,
          identity: label.distinguisher,
          detail: deviceDetail(device, t),
          canView: canViewDevice(device),
        };
      })}
      build={build ? { name: build.name, detail: buildSize(build.size, locale) } : undefined}
      details={{
        note: !build ? t('ios.ui.noBuildIsRegisteredForThisSession', 'No build is registered for this session.') : '',
        action: t('ios.ui.downloadBuild', 'Download build'),
        blocked: !build,
      }}
      notice={notice && notice.build === buildKey ? { text: notice.text, tone: notice.tone } : undefined}
      busy={busy}
      canOpen={!!artifactTab}
      footer={
        build && !artifactTab
          ? t(
              'ios.ui.openInPoIsUnavailableBecauseThis',
              'Open in Po is unavailable because this host cannot preview the build artifact.',
            )
          : undefined
      }
      onView={(id) => {
        const device = devices.find((item) => item.id === id);
        if (!device || !canViewDevice(device)) return;
        const label = labels.get(device.id) ?? { title: deviceTitle(device) };
        props.openTransientTab(iosDeviceTab(device, formatDeviceLabel(label)));
      }}
      onOpenTab={props.variant === 'tab' ? undefined : () => props.openTransientTab(iosActivityTab())}
      onDownload={() => void share(false)}
      onCopy={() => void share(true)}
      onOpen={() => {
        if (artifactTab) props.openTransientTab(artifactTab);
      }}
    />
  );
}
