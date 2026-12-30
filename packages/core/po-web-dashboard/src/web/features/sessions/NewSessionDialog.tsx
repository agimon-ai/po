import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  launchProfileChoice,
  ProfilePicker,
  type ProfileChoice,
  type ProfilePickerProfile,
  type ProfilePickerStatus,
  useProfileCatalog,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import {
  generalSessionDraftKey,
  newSessionDraftStore,
  EMPTY_NEW_SESSION_DRAFT,
  setNewSessionName,
  setNewSessionProfile,
} from '../../stores/newSessionStore';
import { useNewSessionActions } from './useNewSessionActions';

/** The same plain creation form for an admitted workspace or a workspace-free session. */
export function NewSessionDialog({
  workspaceId,
  workspaceRoot,
  hostId,
  onCreated,
  onClose,
}: {
  workspaceId?: string;
  workspaceRoot?: string;
  hostId?: string;
  onCreated?: (sessionId: string) => void;
  onClose: () => void;
}) {
  const { createPlain, loadProfiles } = useNewSessionActions(workspaceId ?? null, onClose, hostId, onCreated);
  const key = workspaceId ?? generalSessionDraftKey(hostId);
  const draft = useStore(newSessionDraftStore, (state) => state[key] ?? EMPTY_NEW_SESSION_DRAFT);
  const catalog = useProfileCatalog(key, loadProfiles);
  return (
    <NewSessionDialogView
      workspaceRoot={workspaceRoot}
      name={draft.name}
      error={draft.error}
      busy={draft.pending}
      profilePicker={
        catalog === undefined
          ? undefined
          : {
              profiles: catalog.profiles,
              status: catalog.status,
              defaultProfile: catalog.defaultProfile,
              value: draft.profile,
              onChange: (choice) => setNewSessionProfile(key, choice),
            }
      }
      onName={(name) => setNewSessionName(key, name)}
      onCreate={() => {
        // Start with the profile the picker showed, not one a later default change would pick.
        const profile = catalog
          ? launchProfileChoice(draft.profile, catalog.profiles, catalog.defaultProfile)
          : draft.profile;
        void createPlain(draft.name, profile === undefined ? undefined : { profile });
      }}
      onClose={onClose}
    />
  );
}

/** Pure composition shared by production and deterministic approval stories. */
export function NewSessionDialogView({
  workspaceRoot,
  name,
  error,
  busy,
  profilePicker,
  onName,
  onCreate,
  onClose,
}: {
  workspaceRoot?: string;
  name: string;
  error: string;
  busy: boolean;
  /** Absent when the target has no profile list, such as a workspace-free session. */
  profilePicker?: {
    profiles: readonly ProfilePickerProfile[];
    status: ProfilePickerStatus;
    defaultProfile?: string;
    value: ProfileChoice;
    onChange: (choice: ProfileChoice) => void;
  };
  onName: (name: string) => void;
  onCreate: () => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent width="md" data-testid="new-session-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('webDashboard.welcome.newSession', 'New session')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {workspaceRoot === undefined ? null : (
            <p className="truncate text-sm text-po-dim" title={workspaceRoot}>
              {workspaceRoot}
            </p>
          )}
          <label htmlFor="new-session-name" className="flex flex-col gap-1">
            <span className="text-base font-medium text-po-text">
              {t('webDashboard.newSession.nameLabel', 'Name (optional)')}
            </span>
            <Input
              id="new-session-name"
              data-testid="new-session-name"
              value={name}
              autoFocus
              disabled={busy}
              onChange={(event) => onName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !busy) onCreate();
              }}
              placeholder={t('webDashboard.newSession.namePlaceholder', 'Session name')}
            />
          </label>
          {profilePicker === undefined ? null : <ProfilePicker {...profilePicker} disabled={busy} />}
          {error ? (
            <p role="alert" data-testid="new-session-error" className="text-sm text-po-red">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button variant="outline" data-testid="new-session-cancel" onClick={onClose} disabled={busy}>
              {t('webDashboard.common.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" data-testid="new-session-create" onClick={onCreate} disabled={busy}>
              {busy ? t('webDashboard.common.creating', 'Creating…') : t('webDashboard.presets.create', 'Create')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
