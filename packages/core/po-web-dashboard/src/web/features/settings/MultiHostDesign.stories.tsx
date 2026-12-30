import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
} from '@agimon-ai/po-web-components';
/* P2/P3b source-backed target, not connected UI.
 * GET /api/plugins/session-peer/links lists public peers. POST link/prepare,
 * link/accept {invite}, link/unlink {hostId} require peer.link on the owning host.
 * Web quick tunnels cannot be added or linked. No P4 groups editor or P5 PWA broker.
 */
import { railSession } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

function storyTheme(scheme: 'light' | 'dark'): CSSProperties {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!;
  return { ...themeCssVariables(theme), colorScheme: scheme } as CSSProperties;
}

type Page = 'rail' | 'hosts' | 'add' | 'link' | 'forget' | 'unlink';
type Phase = 'ready' | 'loading' | 'error' | 'denied' | 'confirm' | 'linked' | 'empty';
const HOSTS = [
  { id: '11111111-1111-4111-8111-111111111111', label: 'Studio Mac', origin: 'studio.example.com' },
  { id: '22222222-2222-4222-8222-222222222222', label: 'Travel Mac', origin: 'travel.example.com' },
];
const SESSIONS = [
  {
    host: HOSTS[0]!,
    session: railSession({ id: 'review', name: 'Review the release', active: true, status: 'running · 3m' }),
  },
  {
    host: HOSTS[1]!,
    session: railSession({ id: 'review', name: 'Review the release', status: 'Waiting for you', awaitingInput: true }),
  },
  { host: HOSTS[0]!, session: railSession({ id: 'notes', name: 'Prepare release notes' }) },
];
function HostPicker({ label, value }: { label: string; value: string }) {
  return (
    <Label className="flex flex-col items-stretch gap-2">
      {label}
      <Select defaultValue={value}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {HOSTS.map((host) => (
            <SelectItem key={host.id} value={host.id}>
              {host.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Label>
  );
}
function MultiHost({
  scheme = 'light',
  page = 'rail',
  phase = 'ready',
}: {
  scheme?: 'light' | 'dark';
  page?: Page;
  phase?: Phase;
}) {
  return (
    <div
      style={storyTheme(scheme)}
      className="flex min-h-screen w-screen flex-col bg-po-bg font-sans text-base text-po-text"
    >
      <header className="flex items-center justify-between border-b border-po-border p-4">
        <span className="text-2xl font-semibold text-po-hi">Po</span>
        <Button variant="ghost">Settings</Button>
      </header>
      <div className="flex flex-1 flex-col md:flex-row">
        <aside
          aria-label="Sessions across all hosts"
          className="flex w-full shrink-0 flex-col gap-3 border-r border-po-border bg-po-rail p-4 md:w-80"
        >
          <h1 className="text-lg font-semibold text-po-hi">Sessions</h1>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline">Hosts · 2</Button>
            <Button variant="ghost">Add host</Button>
          </div>
          <p className="text-sm text-po-dim">All hosts · po</p>
          {phase === 'loading' && page === 'rail' ? (
            <>
              <Spinner label="Connecting to Travel Mac" />
              <p className="text-sm text-po-dim">Travel Mac is connecting. Studio Mac stays available.</p>
            </>
          ) : null}
          {phase === 'error' && page === 'rail' ? (
            <div role="alert" className="flex flex-col gap-2 rounded-lg border border-po-edge-red p-3">
              <p className="text-po-red">Travel Mac is unreachable</p>
              <p className="text-sm text-po-dim">Studio Mac is still connected.</p>
              <Button variant="outline">Retry Travel Mac</Button>
            </div>
          ) : null}
          {phase === 'empty' ? (
            <p>No sessions yet. Start a session on either host.</p>
          ) : (
            SESSIONS.filter(
              ({ host }) => page !== 'rail' || phase === 'ready' || host.id === '11111111-1111-4111-8111-111111111111',
            ).map(({ host, session }) => (
              <Button
                variant="ghost"
                size="card"
                key={`${host.id}/${session.id}`}
                type="button"
                aria-label={`Open ${session.name} on ${host.label}`}
                aria-current={session.active ? 'page' : undefined}
                data-active={session.active || undefined}
                className="flex min-h-11 flex-col gap-1 rounded-lg border border-po-border-soft p-3 text-left focus-visible:outline-2 focus-visible:outline-po-green data-active:border-po-edge-green data-active:bg-po-tint-green"
              >
                <span className="font-semibold text-po-hi">{session.name}</span>
                <span
                  data-awaiting={session.awaitingInput || undefined}
                  className="text-sm text-po-dim data-awaiting:text-po-magenta"
                >
                  {session.status}
                </span>
                <span className="text-sm text-po-dim">{host.label} · po</span>
              </Button>
            ))
          )}
        </aside>
        <main className="flex min-w-0 flex-1 flex-col gap-5 p-6">
          <h2 className="text-2xl font-semibold text-po-hi">
            {page === 'rail'
              ? 'Review the release'
              : page === 'add'
                ? 'Add host'
                : page === 'link'
                  ? 'Link hosts'
                  : 'Hosts'}
          </h2>
          {page === 'rail' ? (
            <>
              <p className="text-sm text-po-dim">Studio Mac · po</p>
              <p>The release review is running on Studio Mac.</p>
            </>
          ) : page === 'add' ? (
            <div className="flex max-w-lg flex-col gap-4 rounded-lg border border-po-border bg-po-panel p-5">
              <p>Add a named-tunnel host to this cockpit. Pairing trusts its plugin code, but does not link hosts.</p>
              <Label htmlFor="host-label">Host label</Label>
              <Input id="host-label" defaultValue="Travel Mac" />
              <Label htmlFor="host-origin">Host address</Label>
              <Input
                id="host-origin"
                defaultValue={
                  phase === 'denied' ? 'https://travel-calm.trycloudflare.com' : 'https://travel.example.com'
                }
                aria-invalid={phase === 'denied'}
                aria-describedby="host-help"
              />
              <p
                id="host-help"
                data-denied={phase === 'denied' || undefined}
                className="text-sm text-po-dim data-denied:text-po-red"
              >
                {phase === 'denied'
                  ? 'Quick-tunnel hosts cannot be added here. Add this host in the Po app instead.'
                  : 'Your sign-in stays separate for every host.'}
              </p>
              <Button variant="primary" disabled={phase === 'denied'}>
                Continue to pairing
              </Button>
              <Button variant="outline">Cancel</Button>
            </div>
          ) : page === 'link' ? (
            <div className="flex max-w-lg flex-col gap-4 rounded-lg border border-po-border bg-po-panel p-5">
              <p>Connect two paired hosts so sessions in matching groups can communicate directly.</p>
              <p className="text-sm text-po-dim">
                Pairing alone does not allow this. Links do not extend to other hosts.
              </p>
              <HostPicker label="First host" value="11111111-1111-4111-8111-111111111111" />
              <HostPicker label="Second host" value="22222222-2222-4222-8222-222222222222" />
              <p className="text-sm text-po-dim">
                Travel Mac · {phase === 'denied' ? 'travel-calm.trycloudflare.com' : 'travel.example.com'}
              </p>
              {phase === 'denied' ? (
                <p role="alert" className="text-po-red">
                  Quick-tunnel hosts cannot be linked on the web. Use the Po app with device-key and biometric
                  confirmation on each host.
                </p>
              ) : null}
              {phase === 'error' ? (
                <p role="alert" className="text-po-red">
                  The link invitation expired. Start again to confirm both hosts.
                </p>
              ) : null}
              {phase === 'loading' ? (
                <Spinner label="Linking your hosts" />
              ) : phase === 'linked' ? (
                <>
                  <Badge tone="green">Hosts linked</Badge>
                  <p>
                    Studio Mac and Travel Mac can communicate through matching groups, even after this cockpit closes.
                  </p>
                  <Button variant="outline">Done</Button>
                </>
              ) : (
                <>
                  {phase !== 'denied' ? (
                    <>
                      <p>1. Studio Mac · {phase === 'confirm' ? 'Passkey confirmed' : 'Confirmation needed'}</p>
                      <p>2. Travel Mac · Confirm separately with a passkey</p>
                    </>
                  ) : null}
                  <Button variant="primary" disabled={phase === 'denied'}>
                    {phase === 'denied'
                      ? 'Linking unavailable on web'
                      : phase === 'confirm'
                        ? 'Confirm Travel Mac with passkey'
                        : 'Confirm Studio Mac with passkey'}
                  </Button>
                  <Button variant="outline">Cancel</Button>
                </>
              )}
              <p className="text-sm text-po-dim">
                Only public link details pass through this cockpit. Link secrets stay on your hosts.
              </p>
            </div>
          ) : (
            <>
              <p>Each host has its own connection and trusted plugins.</p>
              <section
                aria-label="Paired hosts"
                className="max-w-xl divide-y divide-po-border rounded-lg border border-po-border bg-po-panel"
              >
                {HOSTS.map((host) => (
                  <div key={host.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div>
                      <h3 className="font-semibold text-po-hi">{host.label}</h3>
                      <p className="break-all text-sm text-po-dim">{host.origin} · Connected</p>
                    </div>
                    <Button variant="danger-outline">Forget</Button>
                  </div>
                ))}
              </section>
              <div>
                <Button variant="outline">Add host</Button>
              </div>
              <h3 className="text-lg font-semibold text-po-hi">Host links</h3>
              <div className="flex max-w-xl flex-wrap items-center justify-between gap-3 rounded-lg border border-po-border bg-po-panel p-4">
                <div>
                  <p className="font-semibold text-po-hi">Studio Mac ↔ Travel Mac</p>
                  <p className="text-sm text-po-dim">Linked · Matching groups can communicate.</p>
                </div>
                <Button variant="danger-outline">Unlink</Button>
              </div>
              <div>
                <Button variant="outline">Link hosts</Button>
              </div>
              <p className="text-sm text-po-dim">Forgetting a host here keeps its host links. Unlinking is separate.</p>
            </>
          )}
        </main>
      </div>
      <Dialog open={page === 'forget' || page === 'unlink'}>
        <DialogContent style={storyTheme(scheme)}>
          <DialogHeader className="flex-col items-start">
            <DialogTitle>{page === 'forget' ? 'Forget Travel Mac?' : 'Unlink these hosts?'}</DialogTitle>
            <DialogDescription>
              {page === 'forget'
                ? 'Remove Travel Mac from this cockpit. Pair again to reconnect. Its host links stay in place.'
                : 'Stop peer delivery between Studio Mac and Travel Mac. Both hosts stay paired with this cockpit.'}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            {page === 'forget'
              ? 'Studio Mac stays connected.'
              : 'Queued deliveries are revoked. Confirm with a passkey on the host that owns this link.'}
          </DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button variant="outline">Cancel</Button>
            <Button variant="danger">{page === 'forget' ? 'Forget host' : 'Confirm unlink with passkey'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
const meta = { title: 'Dashboard/Design/Multi-host', component: MultiHost, tags: ['style-system', 'mockup'] };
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
export const QuickTunnelAddDenied = { render: () => <MultiHost page="add" phase="denied" /> };
export const LinkExpired = { render: () => <MultiHost page="link" phase="error" /> };
export const Linked = { render: () => <MultiHost page="link" phase="linked" /> };
export const ForgetHost = { render: () => <MultiHost page="forget" /> };
export const UnlinkHosts = { render: () => <MultiHost page="unlink" /> };
