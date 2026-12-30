import { t } from '@agimon-ai/po-core/native';
import type { LaunchProfileCatalog, WebPluginNewSessionContext, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  Label,
  ListRow,
  Panel,
  PlusIcon,
  RefreshIcon,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Switch,
} from '@agimon-ai/po-native-components';
import {
  type CloudSessionPreview,
  HOST_SLOTS,
  ToolRendererBoundary,
  workspaceSlotFills,
} from '@agimon-ai/po-web-dashboard/core';
import type { PiSessionHistoryItem } from '@agimon-ai/po-web-dashboard/types';
import { createElement, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  coordinatorProfiles,
  createProfile,
  type CreateProfileInput,
  listHistory,
  type ResumeSource,
  resumeThread,
} from '../services/hostActions';
import { recordNativeLog } from '../services/logExport';
import { CloudAudienceForm } from './CloudAudienceForm';
import { ResumeSheetView, resumeSheetStyles as styles } from './ResumeSheetView';

export { ResumeSheetView } from './ResumeSheetView';

export type NewSessionTarget = { workspaceId: string; workspaceRoot: string } | { hostId: string };

export interface NewSessionSheetProps {
  target: NewSessionTarget | null;
  /** The new-session context a plugin fill receives; the plain sheet uses the same calls. */
  context: (target: NewSessionTarget, preview?: CloudSessionPreview) => WebPluginNewSessionContext;
  cloud?: { key: string; team: string; preview: (choice?: string | null) => Promise<CloudSessionPreview> };
  slotProps: (target: NewSessionTarget) => WebPluginSlotProps;
}

/** The cockpit's plain new-session dialog: an optional name, then the session opens. */
function PlainNewSession({
  context,
  hideWorkspace = false,
}: {
  context: WebPluginNewSessionContext;
  hideWorkspace?: boolean;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const create = async () => {
    setBusy(true);
    setError('');
    const failure = await context.createPlain(name);
    if (failure === undefined) return;
    setError(failure);
    setBusy(false);
  };
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('native.sessionSheets.newSession', 'New session')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.body}>
        {!hideWorkspace ? (
          <Text style={styles.root} numberOfLines={1} ellipsizeMode="middle">
            {context.workspaceRoot}
          </Text>
        ) : null}
        <View style={styles.field}>
          <Label>{t('native.sessionSheets.name', 'Name')}</Label>
          <Input
            value={name}
            onChangeText={setName}
            placeholder={t('native.sessionSheets.optional', 'Optional')}
            accessibilityLabel={t('native.sessionSheets.sessionName', 'Session name')}
          />
        </View>
        {error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <Button
          variant="primary"
          size="lg"
          loading={busy}
          loadingLabel={t('native.sessionSheets.creating', 'Creating')}
          onPress={() => void create()}
        >
          {t('native.sessionSheets.createSession', 'Create session')}
        </Button>
      </SheetBody>
    </>
  );
}

/**
 * The new-session sheet. A workspace plugin's `new-session` fill (po-git's branch choices) replaces
 * the plain sheet, exactly as it replaces the cockpit's dialog.
 */
export function NewSessionSheet({ target, context, slotProps, cloud }: NewSessionSheetProps) {
  const fill =
    target === null || 'hostId' in target
      ? undefined
      : workspaceSlotFills(target.workspaceId, HOST_SLOTS.newSession).find((entry) => entry.component !== undefined);
  const ctx = target === null ? null : context(target);
  const plain =
    target && ctx ? (
      <PlainNewSession
        key={'hostId' in target ? 'general:' + target.hostId : target.workspaceId}
        context={ctx}
        hideWorkspace={'hostId' in target}
      />
    ) : null;
  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && ctx?.close()}>
      <SheetContent {...(cloud ? { snapPoints: ['100%'], background: 'bg' as const } : {})}>
        {target === null || ctx === null ? null : cloud ? (
          <CloudAudienceForm
            key={cloud.key + ctx.workspaceId}
            cloud={cloud}
            create={(preview) => context(target, preview).createPlain()}
          />
        ) : fill?.component ? (
          <ToolRendererBoundary key={JSON.stringify([ctx.workspaceId, fill.pluginId, fill.id])} toolName={fill.id}>
            {(failed) =>
              failed || !fill.component
                ? plain
                : createElement(fill.component, { ...slotProps(target), newSession: ctx })
            }
          </ToolRendererBoundary>
        ) : (
          plain
        )}
      </SheetContent>
    </Sheet>
  );
}

type CoordinatorTarget = { hostId: string; workspaceId?: string; owner: string; initialProfile?: string };

/** Adds an assistant from a launch-only profile choice, optionally as the coordinator. Closing never posts or changes a default. */
export function CoordinatorProfileSheet({
  target,
  coordinatorBlocked,
  onClose,
  onCreate,
}: {
  target: CoordinatorTarget | null;
  /** Why this assistant cannot act as coordinator, such as an existing one. Absent offers the choice. */
  coordinatorBlocked?: string;
  onClose: () => void;
  onCreate: (target: CoordinatorTarget, profile: string, actAsCoordinator: boolean) => Promise<string | undefined>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Sheet open={target !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <SheetContent>
        {target ? (
          <CoordinatorProfileForm
            key={JSON.stringify(target)}
            target={target}
            coordinatorBlocked={coordinatorBlocked}
            onClose={onClose}
            onCreate={onCreate}
            busy={busy}
            setBusy={setBusy}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function CoordinatorProfileForm({
  target,
  coordinatorBlocked,
  onClose,
  onCreate,
  busy,
  setBusy,
}: {
  target: CoordinatorTarget;
  coordinatorBlocked?: string;
  onClose: () => void;
  onCreate: (target: CoordinatorTarget, profile: string, actAsCoordinator: boolean) => Promise<string | undefined>;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  const [catalog, setCatalog] = useState<LaunchProfileCatalog>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [profile, setProfile] = useState<string | undefined>(target.initialProfile);
  const [savedProfile, setSavedProfile] = useState<{ name: string; displayName: string }>();
  const [catalogError, setCatalogError] = useState<string>();
  const [actAsCoordinator, setActAsCoordinator] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<CreateProfileInput>();
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void coordinatorProfiles(target.hostId, target.workspaceId, controller.signal).then((value) => {
      if (!value || controller.signal.aborted) return;
      setCatalog('error' in value ? undefined : value);
      setCatalogError('error' in value ? value.error : undefined);
      setLoading(false);
    });
    return () => controller.abort();
  }, [target, revision]);
  const create = async () => {
    if (loading || busy || !profile || !catalog?.profiles.some((item) => item.name === profile)) return;
    setBusy(true);
    setError('');
    try {
      const failure = await onCreate(target, profile, actAsCoordinator && !coordinatorBlocked);
      if (failure === undefined) onClose();
      else setError(failure);
    } catch (error) {
      recordNativeLog('warn', 'sessionSheets.createAssistant.failed', error);
      setError(t('native.sessionSheets.addBotFailed', 'Po could not add the assistant. Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (busy || !draft) return;
    setBusy(true);
    setError('');
    try {
      const result = await createProfile(draft, target.hostId);
      if ('error' in result) return setError(result.error);
      // Keep the saved name visible while the workspace confirms it is available to launch.
      setSavedProfile({ name: result.name, displayName: draft.displayName.trim() });
      setDraft(undefined);
      setProfile(result.name);
      setLoading(true);
      setRevision((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };
  return draft ? (
    <CoordinatorNewProfileView
      value={draft}
      busy={busy}
      error={error}
      onChange={setDraft}
      onBack={() => {
        setDraft(undefined);
        setError('');
      }}
      onSave={() => void save()}
    />
  ) : (
    <CoordinatorProfileSheetView
      catalog={catalog}
      catalogError={catalogError}
      loading={loading}
      savedProfile={savedProfile}
      profile={profile}
      actAsCoordinator={actAsCoordinator}
      coordinatorBlocked={coordinatorBlocked}
      busy={busy}
      error={error}
      onProfile={setProfile}
      onActAsCoordinator={setActAsCoordinator}
      onReload={() => setRevision((value) => value + 1)}
      onNewProfile={() => {
        setDraft({ displayName: '', alias: '', preset: 'focused' });
        setError('');
      }}
      onCreate={() => void create()}
    />
  );
}

// The profile API's persona presets; the server owns their personality text.
// Labels read at render, so they follow the current language.
const PERSONALITIES = [
  { value: 'focused', label: () => t('native.sessionSheets.personality.focused', 'Focused') },
  { value: 'friendly', label: () => t('native.sessionSheets.personality.friendly', 'Friendly') },
  { value: 'creative', label: () => t('native.sessionSheets.personality.creative', 'Creative') },
  { value: 'persuasive', label: () => t('native.sessionSheets.personality.persuasive', 'Persuasive') },
] as const;

/** Names a new personal profile on the coordinator's computer. Its default profile stays unchanged. */
export function CoordinatorNewProfileView({
  value,
  busy,
  error,
  onChange,
  onBack,
  onSave,
}: {
  value: CreateProfileInput;
  busy: boolean;
  error: string;
  onChange: (value: CreateProfileInput) => void;
  onBack: () => void;
  onSave: () => void;
}) {
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('native.sessionSheets.createProfile', 'Create profile')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.body}>
        <SheetDescription>
          {t('native.sessionSheets.createProfile.description', 'Choose a name and how Po works with you.')}
        </SheetDescription>
        <View style={styles.field}>
          <Label>{t('native.sessionSheets.name', 'Name')}</Label>
          <Input
            value={value.displayName}
            onChangeText={(displayName) => onChange({ ...value, displayName })}
            accessibilityLabel={t('native.sessionSheets.profileName', 'Profile name')}
            disabled={busy}
          />
        </View>
        <View style={styles.field}>
          <Label>{t('native.sessionSheets.profileId', 'Profile ID')}</Label>
          <Input
            value={value.alias}
            onChangeText={(alias) => onChange({ ...value, alias })}
            placeholder={t('native.sessionSheets.profileId.placeholder', 'Lowercase letters, numbers, and hyphens')}
            accessibilityLabel={t('native.sessionSheets.profileId', 'Profile ID')}
            autoCapitalize="none"
            autoCorrect={false}
            disabled={busy}
          />
        </View>
        <Select
          title={t('native.sessionSheets.personality', 'Personality')}
          value={value.preset}
          onValueChange={(preset) => {
            const choice = PERSONALITIES.find((item) => item.value === preset);
            if (choice) onChange({ ...value, preset: choice.value });
          }}
          disabled={busy}
          options={PERSONALITIES.map((item) => ({ value: item.value, label: item.label() }))}
        />
        {error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <Button
          variant="primary"
          loading={busy}
          loadingLabel={t('native.common.saving', 'Saving')}
          disabled={!value.displayName.trim() || !value.alias.trim()}
          onPress={onSave}
        >
          {t('native.sessionSheets.saveProfile', 'Save profile')}
        </Button>
        <Button variant="ghost" disabled={busy} onPress={onBack}>
          {t('native.common.back', 'Back')}
        </Button>
      </SheetBody>
    </>
  );
}

/** Deterministic composition shared by the recovery flow and its design stories. The header's close dismisses it. */
export function CoordinatorProfileSheetView({
  catalog,
  catalogError,
  loading,
  profile,
  savedProfile,
  actAsCoordinator = false,
  coordinatorBlocked,
  busy,
  error,
  onProfile,
  onActAsCoordinator,
  onReload,
  onNewProfile,
  onCreate,
}: {
  catalog?: LaunchProfileCatalog;
  catalogError?: string;
  loading: boolean;
  profile?: string;
  savedProfile?: { name: string; displayName: string };
  actAsCoordinator?: boolean;
  coordinatorBlocked?: string;
  busy: boolean;
  error: string;
  onProfile: (profile: string) => void;
  onActAsCoordinator: (value: boolean) => void;
  onReload: () => void;
  onNewProfile: () => void;
  onCreate: () => void;
}) {
  const profiles = catalog?.profiles ?? [];
  const selected = profiles.some((item) => item.name === profile);
  const awaitingSavedProfile = savedProfile !== undefined && savedProfile.name === profile && !selected;
  const status = loading
    ? t('native.sessionSheets.loadingProfiles', 'Loading profiles…')
    : (catalogError ??
      (awaitingSavedProfile
        ? t('native.sessionSheets.notAvailableYet', 'Not available to launch here yet.')
        : !catalog || catalog.readiness === 'unavailable'
          ? t('native.sessionSheets.someUnavailable', 'Some profiles could not be loaded.')
          : profiles.length === 0
            ? t('native.sessionSheets.noProfiles', 'No profiles are available here.')
            : undefined));
  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('native.sessionSheets.createBot', 'Create assistant')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.body}>
        <SheetDescription>
          {t(
            'native.sessionSheets.createBot.description',
            'Choose a profile for the new assistant. Your defaults stay unchanged.',
          )}
        </SheetDescription>
        <Panel style={sheetStyles.card}>
          <ListRow
            title={
              awaitingSavedProfile
                ? t('native.sessionSheets.savedProfile', '{name} (saved)', { name: savedProfile.displayName })
                : t('native.sessionSheets.profile', 'Profile')
            }
            {...(status ? { description: status } : {})}
            style={sheetStyles.divider}
            trailing={
              profiles.length > 0 ? (
                <Select
                  title={t('native.sessionSheets.profile', 'Profile')}
                  placeholder={t('native.sessionSheets.choose', 'Choose')}
                  searchPlaceholder={t('native.sessionSheets.searchProfiles', 'Search profiles')}
                  avatars
                  onRefresh={onReload}
                  value={profile}
                  onValueChange={onProfile}
                  disabled={loading || busy}
                  options={profiles.map((item) => ({
                    value: item.name,
                    label: item.identity?.name || item.name,
                    ...(item.identity?.name && item.identity.name !== item.name ? { detail: item.name } : {}),
                  }))}
                />
              ) : status && !loading ? (
                <Button
                  variant="ghost"
                  size="icon-md"
                  accessibilityLabel={t('native.sessionSheets.reloadProfiles', 'Reload profiles')}
                  disabled={busy}
                  onPress={onReload}
                >
                  <RefreshIcon size={18} />
                </Button>
              ) : null
            }
          />
          <ListRow
            title={t('native.sessionSheets.newProfile', 'New profile')}
            leading={<PlusIcon size={18} color="green" />}
            disabled={busy}
            onPress={onNewProfile}
          />
        </Panel>
        <Panel style={sheetStyles.card}>
          <ListRow
            title={t('native.sessionSheets.actAsCoordinator', 'Act as coordinator')}
            description={
              coordinatorBlocked ||
              t(
                'native.sessionSheets.coordinator.description',
                'Oversees the other sessions here and keeps their logbook.',
              )
            }
            disclosure={false}
            trailing={
              <Switch
                value={actAsCoordinator && !coordinatorBlocked}
                onValueChange={onActAsCoordinator}
                disabled={busy || Boolean(coordinatorBlocked)}
                accessibilityLabel={t('native.sessionSheets.actAsCoordinator', 'Act as coordinator')}
              />
            }
          />
        </Panel>
        {error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        <Button
          variant="primary"
          size="lg"
          loading={busy}
          loadingLabel={t('native.sessionSheets.creating', 'Creating')}
          disabled={loading || !selected}
          onPress={onCreate}
        >
          {t('native.sessionSheets.createBot', 'Create assistant')}
        </Button>
      </SheetBody>
    </>
  );
}

const sheetStyles = StyleSheet.create((theme) => ({
  card: { padding: 0 },
  divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
}));

export interface ResumeSheetProps {
  source: ResumeSource | null;
  onClose: () => void;
  /** Opens the resumed session once the hub lists it; resolves an error message, or undefined. */
  onResumed: (sessionId: string) => Promise<string | undefined>;
}

/** The cockpit's resume dialog: a saved Pi thread, newest first, opens as a session. */
export function ResumeSheet({ source, onClose, onResumed }: ResumeSheetProps) {
  const [threads, setThreads] = useState<PiSessionHistoryItem[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const key = source === null ? '' : 'sessionId' in source ? `s:${source.sessionId}` : `w:${source.workspaceId}`;

  useEffect(() => {
    setThreads(null);
    setError('');
    setBusy(null);
    if (source === null) return;
    let stale = false;
    void listHistory(source).then((result) => {
      if (stale) return;
      if ('error' in result) setError(result.error);
      else setThreads([...result.sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)));
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names the source's content.
  }, [key]);

  const resume = async (threadId: string) => {
    if (source === null || busy !== null) return;
    setBusy(threadId);
    setError('');
    const result = await resumeThread(source, threadId);
    const failure = 'error' in result ? result.error : await onResumed(result.sessionId);
    if (failure === undefined) return;
    setError(failure);
    setBusy(null);
  };

  return (
    <Sheet open={source !== null} onOpenChange={(open) => !open && onClose()}>
      <ResumeSheetView threads={threads} error={error} busy={busy} onResume={(id) => void resume(id)} />
    </Sheet>
  );
}
