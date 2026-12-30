/* P1/P3b target only. Public links contract: po-session/services/peerInboxApi.
 * Pairing is not linking. Forget is local; unlink revokes peer delivery.
 * Runtime code never imports this file. No network, key material or clock-dependent fixtures.
 */
import type { NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  GearIcon,
  HomeIcon,
  MessageIcon,
  Sheet,
  SheetBody,
  SheetContent,
} from '@agimon-ai/po-native-components';
import { nativePlugin } from '@agimon-ai/po-template-advanced/extensions/native';
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ConnectCard } from '../components/ConnectCard';
import { TabBar, TAB_BAR_CLEARANCE } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { AddHostView, HostConfirmationView, HostsView, LinkHostsView } from './HostsView';

type Page = 'rail' | 'hosts' | 'add' | 'link' | 'forget' | 'unlink';
type Phase = 'ready' | 'loading' | 'error' | 'denied' | 'confirm' | 'linked' | 'empty';
const noop = () => undefined;
const HOSTS = [
  { id: '11111111-1111-4111-8111-111111111111', label: 'Studio Mac', origin: 'studio.example.com' },
  { id: '22222222-2222-4222-8222-222222222222', label: 'Travel Mac', origin: 'travel-calm.trycloudflare.com' },
];
// Same session id on two hosts deliberately exercises host-qualified identity.
const SESSIONS = [
  {
    host: HOSTS[0]!,
    session: railSession({ id: 'review', name: 'Review the release', active: true, status: 'running · 3m' }),
  },
  {
    host: HOSTS[1]!,
    session: railSession({ id: 'review', name: 'Review the release', status: 'Waiting for you', awaitingInput: true }),
  },
  {
    host: HOSTS[0]!,
    session: railSession({ id: 'notes', name: 'Prepare release notes', status: 'idle · done 2m ago' }),
  },
];

function MultiHost({
  scheme = 'light',
  page = 'rail',
  phase = 'ready',
}: {
  scheme?: DesignScheme;
  page?: Page;
  phase?: Phase;
}) {
  const [firstHostUUID, setFirstHost] = useState(HOSTS[0]!.id);
  const [secondHostUUID, setSecondHost] = useState(HOSTS[1]!.id);
  const [headerAction, setHeaderAction] = useState<ReactNode>(null);
  const Sessions = nativePlugin.host?.nativeTemplates?.[0]?.screens.sessions;
  const source = templateRailStub().rail.workspaces[0]!;
  const workspaces =
    phase === 'empty'
      ? []
      : HOSTS.map((host, index) => ({
          ...source,
          id: `${host.id}/po`,
          name: 'Po',
          root: index === 0 ? '/Users/me/po' : '/work/projects/po',
          sessions: SESSIONS.filter((entry) => entry.host.id === host.id).map(({ session }) => ({
            ...session,
            id: `${host.id}/${session.id}`,
          })),
        }));
  const hostPresentation: NonNullable<NativeTemplateSessionsProps['hostPresentation']> = {
    hosts: HOSTS.map((host, index) => ({
      id: host.id,
      label: host.origin,
      onRetry: noop,
      status: index === 1 && (phase === 'error' || phase === 'loading') ? 'disconnected' : 'connected',
      addWorkspaceActions: templateRailStub().rail.actions,
    })),
    hostForId: Object.fromEntries(
      workspaces.flatMap((workspace) =>
        [workspace.id, ...workspace.sessions.map(({ id }) => id)].map((id) => [id, id.slice(0, id.indexOf('/'))]),
      ),
    ),
  };
  const Container = page === 'rail' ? View : ScrollView;
  const viewHosts = HOSTS.map((host) => ({ ...host, status: 'Connected' }));
  const title = page === 'rail' ? 'Sessions' : page === 'add' ? 'Add host' : page === 'link' ? 'Link hosts' : 'Hosts';
  return (
    <PhoneFrame scheme={scheme}>
      <View style={[styles.screen, page === 'rail' && styles.rail]}>
        <Container
          {...(page === 'rail' ? { style: styles.sessionsContent } : { contentContainerStyle: styles.content })}
        >
          <View style={styles.titleRow}>
            <Text style={styles.title} accessibilityRole="header">
              {title}
            </Text>
            {page === 'rail' ? headerAction : null}
          </View>
          {page === 'rail' ? (
            Sessions ? (
              <Sessions
                workspaces={workspaces}
                actions={templateRailStub().rail.actions}
                openSession={noop}
                hostPresentation={hostPresentation}
                setHeaderAction={setHeaderAction}
              />
            ) : null
          ) : page === 'add' ? (
            <AddHostView>
              <ConnectCard
                onPair={noop}
                onCancel={noop}
                cameraEnabled={false}
                busy={phase === 'loading'}
                error={phase === 'error' ? 'Pairing failed. Scan a new code.' : undefined}
              />
            </AddHostView>
          ) : page === 'link' && phase === 'ready' ? (
            <LinkHostsView
              hosts={viewHosts}
              firstHostUUID={firstHostUUID}
              secondHostUUID={secondHostUUID}
              onFirstHost={setFirstHost}
              onSecondHost={setSecondHost}
              onConfirm={noop}
              onCancel={noop}
            />
          ) : page === 'hosts' && phase === 'ready' ? (
            <HostsView
              hosts={viewHosts}
              links={[{ id: 'studio-travel', label: 'Studio Mac ↔ Travel Mac' }]}
              onForget={noop}
              onUnlink={noop}
              onAddHost={noop}
              onLinkHosts={noop}
            />
          ) : page === 'link' ? (
            <LinkHostsView
              hosts={viewHosts}
              firstHostUUID={firstHostUUID}
              secondHostUUID={secondHostUUID}
              onFirstHost={setFirstHost}
              onSecondHost={setSecondHost}
              onConfirm={noop}
              onCancel={noop}
              onDone={noop}
              phase={
                phase === 'confirm' || phase === 'denied'
                  ? 'confirm'
                  : phase === 'linked'
                    ? 'linked'
                    : phase === 'loading'
                      ? 'loading'
                      : 'error'
              }
              error={
                phase === 'denied'
                  ? 'Face ID was not approved on Travel Mac. No link was completed. Confirm again when you are ready.'
                  : phase === 'error'
                    ? 'The link invitation expired. Start again to confirm both hosts.'
                    : undefined
              }
            />
          ) : (
            <HostsView
              hosts={viewHosts}
              links={[{ id: 'studio-travel', label: 'Studio Mac ↔ Travel Mac' }]}
              onForget={noop}
              onUnlink={noop}
              onAddHost={noop}
              onLinkHosts={noop}
            />
          )}
        </Container>
        <TabBar
          items={[
            { key: 'home', label: 'Home', Icon: HomeIcon },
            { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
            { key: 'settings', label: 'Settings', Icon: GearIcon },
          ]}
          activeKey={page === 'rail' ? 'sessions' : 'settings'}
          onSelect={noop}
        />
        {page === 'forget' || page === 'unlink' ? (
          <Sheet open>
            <SheetContent>
              <SheetBody>
                <HostConfirmationView
                  kind={page === 'forget' ? 'forget' : 'unlink'}
                  label={page === 'forget' ? 'Travel Mac' : 'Studio Mac and Travel Mac'}
                  onConfirm={noop}
                  onCancel={noop}
                />
              </SheetBody>
            </SheetContent>
          </Sheet>
        ) : null}
      </View>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Multi-host',
  component: MultiHost,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <MultiHost /> };
export const Dark = { render: () => <MultiHost scheme="dark" /> };
export const LoadingLight = { render: () => <MultiHost phase="loading" /> };
export const LoadingDark = { render: () => <MultiHost phase="loading" scheme="dark" /> };
export const ErrorLight = { render: () => <MultiHost phase="error" /> };
export const ErrorDark = { render: () => <MultiHost phase="error" scheme="dark" /> };
export const Empty = { render: () => <MultiHost phase="empty" /> };
export const HostsLight = { render: () => <MultiHost page="hosts" /> };
export const HostsDark = { render: () => <MultiHost page="hosts" scheme="dark" /> };
export const AddHostLight = { render: () => <MultiHost page="add" /> };
export const AddHostDark = { render: () => <MultiHost page="add" scheme="dark" /> };
export const LinkHostsLight = { render: () => <MultiHost page="link" /> };
export const LinkHostsDark = { render: () => <MultiHost page="link" scheme="dark" /> };
export const ConfirmSecondHost = { render: () => <MultiHost page="link" phase="confirm" /> };
export const QuickTunnelDeniedLight = { render: () => <MultiHost page="link" phase="denied" /> };
export const QuickTunnelDeniedDark = { render: () => <MultiHost page="link" phase="denied" scheme="dark" /> };
export const LinkExpired = { render: () => <MultiHost page="link" phase="error" /> };
export const Linked = { render: () => <MultiHost page="link" phase="linked" /> };
export const ForgetHost = { render: () => <MultiHost page="forget" /> };
export const ForgetHostDark = { render: () => <MultiHost page="forget" scheme="dark" /> };
export const UnlinkHosts = { render: () => <MultiHost page="unlink" /> };
export const UnlinkHostsDark = { render: () => <MultiHost page="unlink" scheme="dark" /> };

const styles = StyleSheet.create((theme) => {
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    rail: { backgroundColor: theme.colors.rail },
    content: {
      paddingTop: 62 + theme.spacing(4),
      paddingHorizontal: theme.spacing(4),
      paddingBottom: TAB_BAR_CLEARANCE,
      gap: theme.spacing(3),
    },
    sessionsContent: { flex: 1, paddingTop: 62, paddingBottom: TAB_BAR_CLEARANCE },
    titleRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: theme.spacing(4) },
    title: { flex: 1, ...text('3xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    heading: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    body: text('base', theme.colors.text),
    meta: text('sm', theme.colors.dim),
    ask: text('sm', theme.colors.magenta),
    error: text('sm', theme.colors.red),
    actions: { flexDirection: 'row', gap: theme.spacing(2) },
    details: { gap: theme.spacing(1) },
    session: { borderWidth: 1, borderColor: theme.colors['border-soft'], borderRadius: theme.borderRadius.lg },
    selected: { borderColor: theme.colors['edge-green'] },
    group: { padding: theme.spacing(4), gap: theme.spacing(3) },
    hosts: { padding: 0 },
  };
});
