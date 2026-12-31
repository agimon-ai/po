import { useT } from '@agimon-ai/po-core/web';
import {
  PuzzleIcon,
  ArrowUpRightIcon,
  BellIcon,
  Button,
  ChevronUpIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  FolderIcon,
  Dot,
  GearIcon,
  GlobeIcon,
  ImageIcon,
  LanguagesIcon,
  MicIcon,
  MonitorIcon,
  NavTab,
  PaletteIcon,
  SlidersIcon,
  SparklesIcon,
  UserIcon,
} from '@agimon-ai/po-web-components';
import { Link } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState, type ComponentType } from 'react';

import { splitHostId } from '../../lib/hostIdentity';
import {
  REPOSITORY_SECTION_PREFIX,
  settingsScopeTwin,
  settingsSection,
  settingsSectionGroups,
  type SettingsScope,
  type SettingsSection,
  type SettingsWorkspace,
  type SettingsSectionGroup,
} from '../../lib/settingsSections';
import { useProviderAttention } from '../../stores/providerAttentionStore';
import { settingsSearchStore } from '../../stores/settingsSearchStore';
import { useSettingsHosts, useSettingsScope } from './SettingsScopeBar';

/** Host pages get their own mark; a plugin page brings its own or shares the sliders. */
const SECTION_ICON: Readonly<Record<string, ComponentType<{ className?: string }>>> = {
  providers: SparklesIcon,
  ai: SparklesIcon,
  devices: MonitorIcon,
  appearance: PaletteIcon,
  notifications: BellIcon,
  images: ImageIcon,
  remote: GlobeIcon,
  deployment: GlobeIcon,
  hosts: MonitorIcon,
  language: LanguagesIcon,
  extensions: PuzzleIcon,
  repositories: FolderIcon,
  account: UserIcon,
  'account-preferences': UserIcon,
  voice: MicIcon,
};
/** A paired computer's page id is host-qualified and a workspace copy is prefixed, so the mark is looked up by the bare id. */
const sectionIcon = (section: SettingsSection): ComponentType<{ className?: string }> => {
  const id = splitHostId(section.id)?.localId ?? section.id;
  return section.icon ?? SECTION_ICON[id.replace(REPOSITORY_SECTION_PREFIX, '')] ?? SlidersIcon;
};

/** The workspace id is a route value; its words are display copy. */
function workspaceLabel(t: ReturnType<typeof useT>, workspace: SettingsWorkspace): string {
  return workspace === 'repository'
    ? t('webDashboard.settings.menu.workspace.repository', 'repository')
    : t('webDashboard.settings.menu.workspace.general', 'general');
}

/** The bare page id, without a paired computer's qualifier or a workspace copy's prefix. */
const bareSectionId = (section: SettingsSection): string =>
  (splitHostId(section.id)?.localId ?? section.id).replace(REPOSITORY_SECTION_PREFIX, '');

function SectionLinks({
  active,
  sections,
  onNavigate,
  repositoryId,
  attention,
}: {
  active: string | undefined;
  sections: readonly SettingsSection[];
  onNavigate?: () => void;
  repositoryId?: string;
  /** Bare page ids that need the person, marked with a dot so a missing step is seen from the menu. */
  attention?: ReadonlySet<string>;
}) {
  const t = useT();
  return sections.map((section) => {
    const current = section.id === active;
    const Icon = sectionIcon(section);
    const vault = section.panel?.id === 'vault';
    const needsAction = attention?.has(bareSectionId(section)) === true;
    return (
      <NavTab
        key={section.id}
        asChild
        active={current}
        className="min-h-9 min-w-0 gap-2.5 rounded-md px-3 py-2 text-po-text focus-visible:ring-2 focus-visible:ring-po-green data-[active=true]:text-po-green"
      >
        <Link
          to="/settings/$section"
          params={{ section: section.id }}
          search={{ workspace: repositoryId }}
          data-testid={`settings-section-${section.id}`}
          data-vault={vault || undefined}
          aria-current={current ? 'page' : undefined}
          onClick={onNavigate}
        >
          <Icon className="size-4 shrink-0" />
          <span className="block min-w-0 flex-1 first-letter:uppercase">
            {section.label}
            {section.readOnly ? ` ${t('webDashboard.settings.menu.readOnly', '(read-only)')}` : ''}
          </span>
          {needsAction ? (
            <>
              <Dot tone="yellow" size="md" data-testid={`settings-section-attention-${section.id}`} />
              <span className="sr-only">{t('webDashboard.settings.providers.actionNeeded', 'Action needed')}</span>
            </>
          ) : null}
        </Link>
      </NavTab>
    );
  });
}

/**
 * The selected side's scope groups, so a reader knows where each setting is kept. The top bar
 * picks the side and holds the search; a search looks on both sides, each under its own label.
 */
function SectionGroups(props: {
  active: string | undefined;
  groups: readonly SettingsSectionGroup[];
  allGroups: readonly SettingsSectionGroup[];
  onNavigate?: () => void;
  repositoryId?: string;
  attention?: ReadonlySet<string>;
}) {
  const t = useT();
  const { groups, allGroups, ...links } = props;
  const search = useStore(settingsSearchStore, (state) => state.search);
  const query = search.trim().toLocaleLowerCase();
  const matches = query
    ? allGroups
        .map((group) => ({
          ...group,
          sections: group.sections.filter((section) => section.label.toLocaleLowerCase().includes(query)),
        }))
        .filter((group) => group.sections.length > 0)
    : groups;
  return (
    <>
      <div className="flex flex-1 flex-col gap-3">
        {!matches.length ? (
          <p role="status" className="text-sm text-po-dim">
            {t('webDashboard.settings.menu.noMatches', 'No matches. Try a different search.')}
          </p>
        ) : null}
        {matches.map((group) => (
          <section
            key={group.id}
            aria-labelledby={`settings-group-${group.id}`}
            data-testid={`settings-group-${group.id}`}
            className="flex flex-col gap-0.5"
          >
            <div className="flex min-h-7 items-center justify-between gap-2 px-3 py-1">
              <h2 id={`settings-group-${group.id}`} className="text-sm font-medium text-po-dim">
                {group.label}
              </h2>
            </div>
            <SectionLinks {...links} sections={group.sections} />
          </section>
        ))}
      </div>
      <p className="mt-4 border-t border-po-border-soft px-3 pt-3 text-sm text-po-dim">
        {t('webDashboard.settings.menu.otherPlugins', 'Settings for other plugins are in')}{' '}
        <Link
          to="/plugins"
          data-testid="settings-menu-plugins"
          className="inline-flex items-center gap-0.5 text-po-green"
          onClick={links.onNavigate}
        >
          {t('webDashboard.settings.menu.plugins', 'Plugins')}
          <ArrowUpRightIcon aria-hidden className="size-3.5" />
        </Link>
      </p>
    </>
  );
}

export function SettingsMenu({
  active,
  workspace,
  repositoryId,
  hosts: suppliedHosts,
  isSignedInWorkerOrigin = false,
  canManageHosts = false,
}: {
  hosts?: readonly { id: string; name: string }[];
  isSignedInWorkerOrigin?: boolean;
  canManageHosts?: boolean;
  active: string | undefined;
  workspace: SettingsWorkspace;
  repositoryId?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const directory = useRef<HTMLElement>(null);
  const returnLink = useRef<{ link: HTMLAnchorElement; origin?: string; scroll: number } | null>(null);
  useEffect(() => {
    const saved = returnLink.current;
    if (!saved || saved.origin !== active) return;
    returnLink.current = null;
    if (directory.current && saved.link.isConnected) {
      directory.current.scrollTop = saved.scroll;
      saved.link.focus({ preventScroll: true });
    }
  }, [active]);
  const hosts = useSettingsHosts(suppliedHosts);
  const { scope, hostId: activeHost, signedIn } = useSettingsScope({ active, isSignedInWorkerOrigin, canManageHosts });
  const groupsIn = (side: SettingsScope) =>
    settingsSectionGroups(hosts, isSignedInWorkerOrigin, workspace, {
      canManageHosts,
      hostId: activeHost,
      signedIn,
      scope: side,
    });
  // The top bar picks the side; the menu lists only that side, and a search looks on every side,
  // in the top bar's order: Workspace, Host, then Global once signed in.
  const groups = groupsIn(scope);
  const allGroups = [...groupsIn('workspace'), ...groupsIn('host'), ...groupsIn('global')];
  const sections = groups.flatMap((group) => group.sections);
  // A workspace copy has no entry of its own: its host page stays lit. Neither has a panel drawn inside Extensions.
  const lit = sections.some((section) => section.id === active)
    ? active
    : (settingsScopeTwin(active, isSignedInWorkerOrigin)?.id ??
      settingsSection(active, isSignedInWorkerOrigin)?.id ??
      active);
  const current = sections.find((section) => section.id === lit) ?? sections[0];
  const CurrentIcon = current ? sectionIcon(current) : GearIcon;
  const providersNeedAction = useProviderAttention();
  const attention: ReadonlySet<string> = providersNeedAction ? new Set(['providers']) : new Set();

  return (
    <>
      <div className="shrink-0 border-b border-po-border bg-po-panel/40 p-2 lg:hidden">
        <Button
          variant="outline"
          size="sm"
          data-testid="settings-menu-open"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="h-auto w-full justify-between gap-3 px-3 py-2 text-left whitespace-normal"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <CurrentIcon className="h-3.5 w-3.5 shrink-0 text-po-green" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-base font-medium text-po-hi first-letter:uppercase">
                {current?.label ?? workspaceLabel(t, workspace)}
              </span>
              <span className="truncate text-sm font-normal text-po-dim">{current?.detail}</span>
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {attention.size > 0 ? (
              <>
                <Dot tone="yellow" size="md" data-testid="settings-menu-attention" />
                <span className="sr-only">{t('webDashboard.settings.providers.actionNeeded', 'Action needed')}</span>
              </>
            ) : null}
            <ChevronUpIcon className="h-3.5 w-3.5 shrink-0 text-po-faint" />
          </span>
        </Button>
      </div>

      <nav
        ref={directory}
        onClickCapture={(event) => {
          const link = event.target instanceof Element ? event.target.closest('a') : null;
          if (link && link.dataset.vault && link.getAttribute('aria-current') !== 'page')
            returnLink.current = { link, origin: active, scroll: event.currentTarget.scrollTop };
          else returnLink.current = null;
        }}
        data-testid="settings-menu"
        aria-label={t('webDashboard.settings.menu.sections', '{workspace} settings sections', {
          workspace: workspaceLabel(t, workspace),
        })}
        className="hidden w-64 shrink-0 flex-col overflow-y-auto border-r border-po-border-soft px-3 py-6 lg:flex"
      >
        <SectionGroups
          groups={groups}
          allGroups={allGroups}
          active={lit}
          repositoryId={repositoryId}
          attention={attention}
        />
      </nav>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          width="lg"
          data-testid="settings-menu-sheet"
          aria-describedby={undefined}
          className="top-auto bottom-0 left-0 max-h-[min(72dvh,560px)] !w-full !max-w-none translate-x-0 translate-y-0 rounded-t-xl rounded-b-none border-x-0 border-b-0 data-[state=open]:animate-none lg:hidden"
        >
          <span aria-hidden className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-po-border" />
          <DialogHeader
            dismissible
            closeLabel={t('webDashboard.settings.menu.close', 'close settings menu')}
            className="py-2.5"
          >
            <DialogTitle className="first-letter:uppercase">
              {t('webDashboard.settings.menu.title', '{workspace} settings', {
                workspace: workspaceLabel(t, workspace),
              })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="gap-1 p-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <nav
              aria-label={t('webDashboard.settings.menu.sections', '{workspace} settings sections', {
                workspace: workspaceLabel(t, workspace),
              })}
              className="flex flex-col"
            >
              <SectionGroups
                groups={groups}
                active={lit}
                allGroups={allGroups}
                repositoryId={repositoryId}
                attention={attention}
                onNavigate={() => setOpen(false)}
              />
            </nav>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
