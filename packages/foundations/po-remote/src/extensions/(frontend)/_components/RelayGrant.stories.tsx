import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { RelayGrant } from '../_lib/relayGrant';
import { RelayGrantDialog } from './RelayGrantDialog';
import { StoryFrame } from './Story.fixture';

export const meta = { title: 'Web/Remote/RelayGrant', component: RelayGrantPreview, tags: ['style-system', 'mockup'] };
export default meta;
const inventory = [
  ['Launch', 8],
  ['Engineering', 14],
  ['Personal', 9],
  ['Client projects', 6],
] as const;
const workspaces = inventory.map(([workspaceId, count]) => ({
  workspaceId,
  sessionIds: Array.from({ length: count }, (_, i) =>
    workspaceId === 'Launch' && i === 0 ? 'Partner pricing' : workspaceId + ' ' + (i + 1),
  ),
}));
const empty: AccountRelayScope = { workspaces: [], view: false, send: false, start: false, reviewApprovals: false };
const selected = { ...empty, view: true, send: true, workspaces: workspaces.slice(0, 2) };
const example = {
  ...selected,
  workspaces: [{ workspaceId: 'Launch', sessionIds: workspaces[0].sessionIds.slice(1) }, workspaces[1]],
};
const review = {
  account: 'Alex Chen · alex@example.com',
  team: 'Acme',
  computer: 'Alex’s MacBook Pro',
  workspaces: workspaces.map(({ workspaceId, sessionIds }) => ({
    workspaceId,
    name: workspaceId,
    sessions: sessionIds.map((sessionId) => ({ sessionId, title: sessionId })),
  })),
};
type Page =
  | 'link'
  | 'expired'
  | 'linked'
  | 'work'
  | 'permissions'
  | 'review'
  | 'overview'
  | 'stop'
  | 'stale'
  | 'uncertain'
  | 'failed'
  | 'loading'
  | 'unlinked';
function RelayGrantPreview({
  initial = 'link',
  seed = empty,
  active,
}: {
  initial?: Page;
  seed?: AccountRelayScope;
  active?: AccountRelayScope;
}) {
  const [page, go] = useState(initial);
  const [open, setOpen] = useState(true);
  const [retry, setRetry] = useState(false);
  const [grant, setGrant] = useState<RelayGrant>({
    link: 'fixture',
    grantEpoch: '1',
    enabled: !!active,
    reviewRequired: !active,
    scope: active,
    review,
    devices: ['Alex’s iPhone', 'Pixel 9'].map((deviceAdmissionId) => ({ deviceAdmissionId })),
  });
  const cancel = () => setOpen(false);
  const titles = { link: 'Link this Mac', expired: 'Code expired' };
  return (
    <StoryFrame>
      <Button onClick={() => setOpen(true)}>Remote access & privacy</Button>
      {page !== 'link' && page !== 'expired' ? (
        open && (
          <RelayGrantDialog
            initial={{
              page,
              grant,
              draft: seed,
              expandedWorkspace: seed === example && initial === 'work' ? 'Launch' : undefined,
            }}
            close={cancel}
            read={async () => grant}
            change={async (input) => {
              const next = { ...grant };
              if (input.action === 'disconnect')
                next.devices = grant.devices.filter((d) => d.deviceAdmissionId !== input.deviceAdmissionId);
              if (input.action === 'stop') Object.assign(next, { devices: [], enabled: false });
              if (input.action === 'confirm')
                Object.assign(next, { enabled: true, scope: input.scope, reviewRequired: false });
              setGrant(next);
              return { status: 'confirmed', grant: next };
            }}
          />
        )
      ) : (
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (!next) cancel();
          }}
        >
          <DialogContent>
            <DialogTitle>{titles[page]}</DialogTitle>
            <DialogDescription>Alex Chen · alex@example.com · Acme · Alex’s MacBook Pro</DialogDescription>
            <DialogBody>
              <div className="space-y-4 text-sm">
                <p className="text-po-dim">Step 1 of 4 · Link / Workspaces / Permissions / Review</p>
                {page === 'link' && (
                  <>
                    <p>Confirm this code in Po Cloud for the account and team above.</p>
                    <strong className="text-lg">{retry ? 'F6RT Q9PK' : 'MX72 B3TA'}</strong>
                    <p>{retry ? 'New code' : 'Code'} expires in 10 minutes. Linking shares no sessions.</p>
                  </>
                )}
                {page === 'expired' && <p>This code can no longer link your Mac. Request another code.</p>}
              </div>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={cancel}>
                Cancel
              </Button>
              {page === 'expired' && (
                <Button
                  onClick={() => {
                    setRetry(true);
                    go('link');
                  }}
                >
                  Retry
                </Button>
              )}
              {page === 'link' && <Button onClick={() => go('linked')}>Confirm link</Button>}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </StoryFrame>
  );
}
export const Playground = { render: () => <RelayGrantPreview /> };
export const Expired = { render: () => <RelayGrantPreview initial="expired" /> };
export const Linked = { render: () => <RelayGrantPreview initial="linked" /> };
export const Workspaces = { render: () => <RelayGrantPreview initial="work" /> };
export const Exclusion = { render: () => <RelayGrantPreview initial="work" seed={example} /> };
export const Permissions = { render: () => <RelayGrantPreview initial="permissions" seed={example} /> };
export const Review = { render: () => <RelayGrantPreview initial="review" seed={example} /> };
export const Changes = {
  render: () => <RelayGrantPreview initial="review" seed={example} active={{ ...selected, send: false }} />,
};
export const Stale = { render: () => <RelayGrantPreview initial="stale" active={example} /> };
export const Overview = { render: () => <RelayGrantPreview initial="overview" active={example} /> };
export const Stop = { render: () => <RelayGrantPreview initial="stop" active={example} /> };
export const Uncertain = { render: () => <RelayGrantPreview initial="uncertain" active={example} /> };
