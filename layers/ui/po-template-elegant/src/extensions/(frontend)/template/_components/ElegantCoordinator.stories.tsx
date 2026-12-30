import type { WebTemplateRailSession, WebTemplateRailWorkspace } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  PlusIcon,
  TooltipProvider,
} from '@agimon-ai/po-web-components';
import { railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { ElegantSessionList } from './ElegantRail';
import { ElegantSessionCard } from './ElegantSessionCard';
import { ElegantWorkspaceGroup } from './ElegantWorkspaceGroup';

const MIRA = { name: 'mira', label: 'Mira', initials: 'MI' };

const COORDINATOR = railSession({
  id: 'mira-po',
  name: 'mira-po',
  ordinal: 1,
  provenance: 'coordinator',
  coordinator: true,
  coordinatorEligible: true,
  status: 'done',
  profile: MIRA,
});
const SITE = railSession({
  id: 'site',
  name: 'site',
  ordinal: 2,
  coordinatorEligible: true,
  status: 'idle',
});
const WORKFLOW = railSession({
  id: 'workflow',
  name: 'workflow',
  ordinal: 3,
  coordinatorEligible: true,
  status: 'idle',
});

/** A person with no coordinator yet: one plain session at home, two in `po`. */
const UNCOORDINATED: WebTemplateRailWorkspace[] = [
  {
    id: 'home',
    kind: 'session',
    name: 'Home',
    root: '/server/session-workspace',
    available: true,
    legacy: false,
    sessions: [railSession({ id: 'weekend', name: 'Plan a quiet weekend', status: 'done' })],
  },
  {
    id: 'po',
    name: 'po',
    root: '/Users/dev/workspace/po',
    available: true,
    legacy: false,
    canAddCoordinator: true,
    sessions: [SITE, WORKFLOW],
  },
];

const actions = templateRailStub().rail.actions;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  return (
    <TooltipProvider>
      <div
        style={{
          ...storyTheme(scheme),
          ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
        }}
        className="h-screen w-screen bg-po-bg font-sans text-po-text"
      >
        <div className="relative w-80 bg-po-rail py-2">{children}</div>
      </div>
    </TooltipProvider>
  );
}

/** The real control stays closed in a story; this stands in for it, open, at the same spot. */
function OpenMenu({
  trigger,
  className,
  children,
  scheme = 'light',
}: {
  trigger: ReactNode;
  className: string;
  children: ReactNode;
  scheme?: 'light' | 'dark';
}) {
  return (
    <div className={className}>
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="bg-po-panel text-po-hi">
            {trigger}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          style={{
            ...storyTheme(scheme),
            ...(scheme === 'dark' ? themeCssVariables(builtinTheme('po-nord-dark')!) : {}),
          }}
          align="end"
        >
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Step 1a: the Sessions `+` menu offers the home coordinator until one exists. */
function CreateMenuTarget({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <Frame scheme={scheme}>
      <ElegantSessionList
        rail={{
          ...templateRailStub().rail,
          workspaces: UNCOORDINATED,
          coordinatorHosts: [{ label: 'This computer', coordinated: false }],
        }}
      />
      <OpenMenu scheme={scheme} trigger={<PlusIcon className="size-3.5" />} className="absolute top-3.5 right-5">
        <DropdownMenuItem>Create workspace</DropdownMenuItem>
        <DropdownMenuItem>Create session</DropdownMenuItem>
        <DropdownMenuItem className="bg-po-panel">Create assistant</DropdownMenuItem>
      </OpenMenu>
    </Frame>
  );
}

/** Step 1b: a workspace offers a new assistant, which can act as its coordinator. */
function WorkspaceMenuTarget() {
  return (
    <Frame>
      <div className="px-3">
        <ElegantWorkspaceGroup workspace={UNCOORDINATED[1]!} actions={actions} />
      </div>
      <OpenMenu trigger={<KebabIcon className="size-3.5" />} className="absolute top-3 right-5">
        <DropdownMenuItem>Resume Session</DropdownMenuItem>
        <DropdownMenuItem className="bg-po-panel">Add assistant</DropdownMenuItem>
        <DropdownMenuItem>Workspace Settings</DropdownMenuItem>
        <DropdownMenuItem variant="destructive">Delete Workspace</DropdownMenuItem>
      </OpenMenu>
    </Frame>
  );
}

/** Steps 2 and 3: a card's own menu, the coordinator pinned first as the rail already sorts it. */
function CardMenuTarget({ target, children }: { target: WebTemplateRailSession; children: ReactNode }) {
  return (
    <Frame>
      <div className="flex flex-col gap-1 px-3">
        {[COORDINATOR, SITE, WORKFLOW].map((session) =>
          session.id === target.id ? (
            <div key={session.id} className="relative rounded-lg bg-po-panel">
              <ElegantSessionCard session={session} actions={actions} />
              <OpenMenu trigger={<KebabIcon className="h-3 w-3" />} className="absolute top-2 right-2">
                {children}
              </OpenMenu>
            </div>
          ) : (
            <ElegantSessionCard key={session.id} session={session} actions={actions} />
          ),
        )}
      </div>
    </Frame>
  );
}

/** Step 2b: promoting where a coordinator exists swaps the two, so it asks first. */
function ReplaceConfirmTarget() {
  return (
    <div style={storyTheme('light')} className="h-screen w-screen bg-po-bg">
      <Dialog open>
        <DialogContent width="sm" style={storyTheme('light')} aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Make site the coordinator of po?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              <span className="font-semibold text-po-hi">site</span> will see every session in po, message them, and
              start new ones. <span className="font-semibold text-po-hi">mira-po</span> becomes a regular session. Both
              restart to take on their new roles, so anything they are running stops now.
            </DialogDescription>
            <DialogFooter>
              <Button variant="outline" size="md" autoFocus>
                Cancel
              </Button>
              <Button variant="primary" size="md">
                Make coordinator
              </Button>
            </DialogFooter>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const meta = {
  title: 'Templates/Elegant/Coordinator',
  component: ElegantSessionList,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** The Sessions `+` menu before any coordinator exists. */
export const Playground = { render: () => <CreateMenuTarget /> };
export const Dark = { render: () => <CreateMenuTarget scheme="dark" /> };

/** Step 1b: "Add assistant" in a workspace's actions. */
export const WorkspaceAddCoordinator = { render: () => <WorkspaceMenuTarget /> };

/** Step 2a: any session can be promoted from its own menu. */
export const SessionMakeCoordinator = {
  render: () => (
    <CardMenuTarget target={SITE}>
      <DropdownMenuItem>Rename</DropdownMenuItem>
      <DropdownMenuItem>Groups</DropdownMenuItem>
      <DropdownMenuItem className="bg-po-panel">Make coordinator</DropdownMenuItem>
      <DropdownMenuItem>Restart</DropdownMenuItem>
      <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
    </CardMenuTarget>
  ),
};

/** Step 2b: the workspace already has mira-po, so promoting site replaces it. */
export const ReplaceCoordinatorConfirm = { render: () => <ReplaceConfirmTarget /> };

/** Step 3: a coordinator's menu offers the way back. */
export const CoordinatorMakeRegular = {
  render: () => (
    <CardMenuTarget target={COORDINATOR}>
      <DropdownMenuItem>Rename</DropdownMenuItem>
      <DropdownMenuItem>Groups</DropdownMenuItem>
      <DropdownMenuItem className="bg-po-panel">Make regular session</DropdownMenuItem>
      <DropdownMenuItem>Restart</DropdownMenuItem>
      <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
    </CardMenuTarget>
  ),
};

const portrait = new URL(
  '../../../../../../../../packages/core/po-web-dashboard/src/web/features/onboarding/avatars/po.png',
  import.meta.url,
).href;
const profile = { name: 'po', label: 'Po', initials: 'PO', avatarUrl: portrait };
const homeSessions = [
  railSession({ id: 'po', name: 'Po', ordinal: 1, assistant: true, coordinator: true, status: 'idle', profile }),
  railSession({
    id: 'po-notes',
    name: 'Po Notes',
    ordinal: 2,
    assistant: true,
    dormant: true,
    status: 'asleep',
    profile,
  }),
  railSession({ id: 'weekend', name: 'Plan a quiet weekend', ordinal: 3, status: 'done' }),
];
export const SessionRoles = {
  render: () => (
    <Frame>
      {/* Hide only the group link while preserving the session assignment. */}
      <div className="[&_[data-testid^=workspace-coordinator-chip-]]:hidden">
        <ElegantSessionList
          rail={{
            ...templateRailStub().rail,
            workspaces: [
              { ...UNCOORDINATED[0]!, sessions: homeSessions },
              { ...UNCOORDINATED[1]!, sessions: [SITE] },
            ],
          }}
        />
      </div>
    </Frame>
  ),
};
