import type { SessionTransientTabRequest, ProviderSettingsAnchor } from '@agimon-ai/po-core/native';
import type { OrgChartSelection } from '@agimon-ai/po-web-dashboard/core';
import type { NavigationContainerRefWithCurrent } from '@react-navigation/native';

import type { ProviderCandidate } from '../../screens/WorkspaceProviders';
import type { SessionTapTarget } from '../../services/sessionTap';

export type PluginSettingsWorkspace = { workspaceId: string; repoRoot: string; name: string };

export type Routes = {
  Invitation: undefined;
  CloudHosts: { id: string; team: string };
  SelectedSessions: { id: string; permissions?: boolean };
  ConnectionEnded: undefined;
  Tabs: { screen?: 'Home' | 'Sessions' | 'Settings' } | undefined;
  Session: {
    sessionId: string;
    title: string;
    activity?: string;
    refKind?: SessionTapTarget['refKind'];
    refId?: string;
    refRevision?: number;
    directReview?: true;
    dockFace?: string;
    transientTab?: SessionTransientTabRequest;
  };
  HomeBlocker: {
    hostId: string;
    requestIntent: { sessionId: string; requestId: string; revision: number };
  };
  HomeAttention: undefined;
  OrgChart: OrgChartSelection | undefined;
  Page: {
    combinedHostIds?: string[];
    pageId: string;
    title: string;
    workspaceId?: string;
    pageItemId?: string;
    pageTab?: string;
  };
  Workspace: { workspaceId: string; title: string };
  CalendarDetail: { pageId: string; eventId: string; workspaceId?: string };
  ProviderApproval: { workspaceId: string; candidate: ProviderCandidate };
  Hosts: undefined;
  ComputerDetail: { id: string };
  AddHost: undefined;
  LinkHosts: undefined;
  /** `hostId` is the computer Settings chose; each of these screens acts on that computer only. */
  SettingsProviders: { hostId?: string; anchor?: ProviderSettingsAnchor; providerId?: string } | undefined;
  SettingsDevices: { hostId?: string } | undefined;
  SettingsMcp: { hostId?: string } | undefined;
  SettingsRemote: { hostId?: string } | undefined;
  SettingsWorkspaces: { hostId?: string } | undefined;
  SettingsWorkspaceDefaults: WorkspaceParams;
  SettingsWorkspaceGit: WorkspaceParams;
  SettingsWorkspaceMcp: WorkspaceParams;
  SettingsImages: { hostId?: string } | undefined;
  SettingsPlugins: { hostId?: string; workspace?: PluginSettingsWorkspace } | undefined;
  /** One curated or Codex/Claude plugin, on the computer the catalog was read from. */
  SettingsPlugin: { id: string; title: string; hostId?: string; workspace?: PluginSettingsWorkspace; tab?: 'settings' };
  SettingsPresets: { hostId?: string } | undefined;
  SettingsMetrics: { hostId?: string } | undefined;
  SettingsNotifications: undefined;
  SettingsUpdates: undefined;
  SettingsAppearance: undefined;
  SettingsLanguage: undefined;
  SettingsAccount: undefined;
  SettingsTeam: undefined;
  SettingsPanel: {
    id: string;
    title: string;
    hostId?: string;
    environmentId?: string;
    origin?: { sessionId: string; workspaceId: string };
  };
  /** A plugin's settings section, globally or, with `workspace`, as that repository overrides it. */
  SettingsSection: {
    id: string;
    title: string;
    hostId?: string;
    workspace?: { workspaceId: string; repoRoot: string };
  };
};
/** One repository's settings page, on the computer Settings chose. */
type WorkspaceParams = { repositoryId: string; repoRoot: string; title: string; hostId?: string };
/** The app's one navigation container, which controllers outside the navigators steer. */
export type AppNavigation = NavigationContainerRefWithCurrent<Routes>;
export type TabRoutes = {
  Home: undefined;
  Sessions: undefined;
  Settings: undefined;
};
export type SessionRoutes = {
  Conversation: undefined;
  ActivityDetail: { tabId: string };
};
