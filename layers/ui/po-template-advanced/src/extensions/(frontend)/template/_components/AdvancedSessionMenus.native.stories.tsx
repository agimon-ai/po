import { PoNativeProvider } from '@agimon-ai/po-native-components';
import {
  AddWorkspaceSheet,
  AddWorkspaceView,
  SessionGroupsSheet,
  SessionMenuSheet,
  SetupMenuSheet,
  WorkspaceMenuSheet,
} from '@agimon-ai/po-native-dashboard';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. Each sheet opens on its first step; rename and remove confirmation are reached by
 * pressing an item. Render with `-a packages/clients/po-native`.
 */
import { defaultRailWorkspaces, railSession, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

const noop = () => {};
const actions = templateRailStub().rail.actions;
const [workspace] = defaultRailWorkspaces();
const [session] = workspace.sessions;
const pending = workspace.sessions.find((entry) => entry.pendingSetups.length > 0)!;
/** The web groups dialog's sessions, so both hosts show the same groups and members. */
const GROUPED = [
  railSession({ id: 'gate', name: 'gate review', ordinal: 1, groups: ['review', 'release'] }),
  railSession({ id: 'docs', name: 'docs pass', ordinal: 2, groups: ['review'] }),
  railSession({ id: 'tokens', name: 'token audit', ordinal: 3, groups: ['release', 'design'] }),
  railSession({ id: 'notes', name: 'notes', ordinal: 4 }),
];

/** iPhone 17 Pro in points, so the sheet sits where it will on the phone. */
function PhoneFrame({ children, scheme }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  if (scheme !== undefined) {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme(scheme);
  }
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Templates/Advanced/Native session menus',
  component: SessionMenuSheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet session={session} actions={actions} onGroups={noop} onClose={noop} />
    </PhoneFrame>
  ),
};
export const SessionRestartBlocked = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet
        session={railSession({ id: 'busy', name: 'rail redesign', restartBlocked: true })}
        actions={actions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const SessionLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionMenuSheet session={session} actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
export const SessionPinAction = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet
        session={{ ...session, pinEligible: true, pinned: false }}
        actions={{ ...actions, setSessionPinned: async () => undefined }}
        onGroups={noop}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const SessionPinned = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet
        session={{ ...session, pinEligible: true, pinned: true }}
        actions={{ ...actions, setSessionPinned: async () => undefined }}
        onGroups={noop}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const Workspace = {
  render: () => (
    <PhoneFrame>
      <WorkspaceMenuSheet workspace={workspace} actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
export const WorkspaceLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceMenuSheet workspace={workspace} actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
/** Opened from the empty Sessions screen; Browse drills the shared folder fixture in place. */
export const AddWorkspace = {
  render: () => (
    <PhoneFrame>
      <AddWorkspaceSheet open actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
export const AddWorkspaceLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <AddWorkspaceSheet open actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
type AdmissionState = 'discovering' | 'declared' | 'added' | 'error' | 'partial' | 'manual';
const DECLARATIONS = [
  { name: 'Build', instructions: 'Implement the smallest working change. Run the affected tests.' },
  { name: 'Review', instructions: 'Review for concrete defects. Do not edit files.' },
  { name: 'Plan', instructions: 'Explore the repository and propose a plan before writing code.' },
];

const PARTIAL_ADDED_COUNT = 2;
const WORKSPACE_LABEL = 'po-studio';

function AdmissionTarget({ state, scheme }: { state: AdmissionState; scheme: 'light' | 'dark' }) {
  const declared = state === 'declared' || state === 'added' || state === 'partial';
  const addedCount = state === 'partial' ? PARTIAL_ADDED_COUNT : state === 'added' ? 1 : 0;
  return (
    <PhoneFrame scheme={scheme}>
      <AddWorkspaceView
        open
        path="/Users/dev/workspace/po"
        name="po"
        instructions="Keep changes small. Ask before pushing."
        rows={
          declared
            ? DECLARATIONS.map((entry, index) => ({
                ...entry,
                checked: true,
                ...(index < addedCount ? { workspaceId: entry.name } : {}),
                ...(state === 'partial' && index === PARTIAL_ADDED_COUNT
                  ? { error: 'Could not add this workspace. Try again.' }
                  : {}),
              }))
            : []
        }
        discovering={state === 'discovering'}
        error={
          state === 'error'
            ? 'Could not read .po/config.yaml: workspaces[1].name must not be blank. Fix the file, then choose the folder again.'
            : ''
        }
        busy={false}
        manual={state === 'manual'}
        canSubmit={state !== 'discovering' && state !== 'error'}
        onPathChange={noop}
        onNameChange={noop}
        onInstructionsChange={noop}
        onBrowse={noop}
        onToggle={noop}
        onSubmit={noop}
        onClose={noop}
      />
    </PhoneFrame>
  );
}

export const AddWorkspaceDiscovering = { render: () => <AdmissionTarget state="discovering" scheme="dark" /> };
export const AddWorkspaceDiscoveringLight = { render: () => <AdmissionTarget state="discovering" scheme="light" /> };
export const AddWorkspaceDeclared = { render: () => <AdmissionTarget state="declared" scheme="dark" /> };
export const AddWorkspaceDeclaredLight = { render: () => <AdmissionTarget state="declared" scheme="light" /> };
export const AddWorkspaceDeclaredWithAdded = { render: () => <AdmissionTarget state="added" scheme="dark" /> };
export const AddWorkspaceDeclaredWithAddedLight = { render: () => <AdmissionTarget state="added" scheme="light" /> };
export const AddWorkspaceDiscoveryError = { render: () => <AdmissionTarget state="error" scheme="dark" /> };
export const AddWorkspaceDiscoveryErrorLight = { render: () => <AdmissionTarget state="error" scheme="light" /> };
export const AddWorkspacePartialFailure = { render: () => <AdmissionTarget state="partial" scheme="dark" /> };
export const AddWorkspacePartialFailureLight = { render: () => <AdmissionTarget state="partial" scheme="light" /> };
export const AddWorkspaceManualWithInstructions = { render: () => <AdmissionTarget state="manual" scheme="dark" /> };
export const AddWorkspaceManualWithInstructionsLight = {
  render: () => <AdmissionTarget state="manual" scheme="light" />,
};

/** Opened from a session's menu: groups checked on and off, the typed name can become a new one. */
export const SessionGroups = {
  render: () => (
    <PhoneFrame>
      <SessionGroupsSheet session={GROUPED[0]!} sessions={GROUPED} actions={actions} onClose={noop} />
    </PhoneFrame>
  ),
};
export const SessionGroupsLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionGroupsSheet
        session={GROUPED[0]!}
        sessions={GROUPED}
        workspaceLabel={WORKSPACE_LABEL}
        actions={actions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
const HOST_STUDIO_ID = '11111111-1111-4111-8111-111111111111';
const HOST_TRAVEL_ID = '22222222-2222-4222-8222-222222222222';
const STUDIO_GATE_ID = `${HOST_STUDIO_ID}/gate`;
const STUDIO_DOCS_ID = `${HOST_STUDIO_ID}/docs`;
const TRAVEL_WORK_ID = `${HOST_TRAVEL_ID}/travel`;
const MULTI_HOST_SESSIONS = [
  railSession({ id: STUDIO_GATE_ID, name: 'gate review', ordinal: 1, groups: ['review', 'release'] }),
  railSession({ id: STUDIO_DOCS_ID, name: 'docs pass', ordinal: 2, groups: ['review'] }),
  railSession({ id: TRAVEL_WORK_ID, name: 'travel work', ordinal: 3, groups: ['review', 'travel-only'] }),
];
const MULTI_HOST_PRESENTATION = {
  hosts: [
    { id: HOST_STUDIO_ID, label: 'Studio Mac', status: 'connected' as const, onRetry: noop },
    { id: HOST_TRAVEL_ID, label: 'Travel Mac', status: 'disconnected' as const, onRetry: noop },
  ],
  hostForId: {
    [STUDIO_GATE_ID]: HOST_STUDIO_ID,
    [STUDIO_DOCS_ID]: HOST_STUDIO_ID,
    [TRAVEL_WORK_ID]: HOST_TRAVEL_ID,
  },
};
export const SessionGroupsMultiHost = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionGroupsSheet
        session={MULTI_HOST_SESSIONS[0]!}
        sessions={MULTI_HOST_SESSIONS}
        workspaceLabel={WORKSPACE_LABEL}
        hostPresentation={MULTI_HOST_PRESENTATION}
        actions={actions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const SessionGroupsOffline = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionGroupsSheet
        session={MULTI_HOST_SESSIONS[2]!}
        sessions={MULTI_HOST_SESSIONS}
        workspaceLabel="travel-repo"
        hostPresentation={MULTI_HOST_PRESENTATION}
        offline
        actions={actions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const SessionGroupsUnknownOwner = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionGroupsSheet
        session={railSession({ id: 'unmapped-session', name: 'unmapped session', groups: ['review'] })}
        sessions={MULTI_HOST_SESSIONS}
        hostPresentation={MULTI_HOST_PRESENTATION}
        actions={actions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
/** A pending setup's menu: removing it is its only action. */
export const SetupMenu = {
  render: () => (
    <PhoneFrame>
      <SetupMenuSheet
        target={{ sessionId: pending.id, setup: pending.pendingSetups[0]! }}
        removePendingSetup={actions.removePendingSetup}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};

const coordinatorActions = { ...actions, addCoordinator: async () => undefined, setSessionRole: async () => undefined };
export const CoordinatorRole = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet
        session={{ ...session, coordinator: true, coordinatorEligible: true }}
        scope="Home"
        actions={coordinatorActions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const CoordinatorRoleLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <SessionMenuSheet
        session={{ ...session, coordinatorEligible: true }}
        scope={workspace.name}
        actions={coordinatorActions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const CoordinatorRoleRunning = {
  render: () => (
    <PhoneFrame>
      <SessionMenuSheet
        session={{ ...session, restartBlocked: true, coordinatorEligible: true }}
        scope={workspace.name}
        actions={coordinatorActions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const AddCoordinator = {
  render: () => (
    <PhoneFrame>
      <WorkspaceMenuSheet
        workspace={{ ...workspace, sessions: [], canAddCoordinator: true }}
        actions={coordinatorActions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
export const AddCoordinatorLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <WorkspaceMenuSheet
        workspace={{ ...workspace, sessions: [], canAddCoordinator: true }}
        actions={coordinatorActions}
        onClose={noop}
      />
    </PhoneFrame>
  ),
};
