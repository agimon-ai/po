import { useT } from '@agimon-ai/po-core/web';
import { AlertIcon, Button, CheckIcon, CloseIcon, Input, Panel } from '@agimon-ai/po-web-components';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useState, type ReactNode } from 'react';

import { saveStarterAboutYou } from '../lib/firstRunProfile';
import { firstSessionChecklistHidden, hideFirstSessionChecklist } from '../lib/firstSessionWelcome';
import { defaultHostId, splitHostId } from '../lib/hostIdentity';
import { earliestTime, setupChecklistVisible, type SetupStatus, setupSteps } from '../lib/setupChecklist';
import { useSetupStatus } from '../stores/firstRunStore';
import { type SessionsState, sessionsStore } from '../stores/sessionsStore';

/** One line: done ones carry a jade check, open ones the step that finishes them. */
function Row({
  title,
  detail,
  done = false,
  ask = false,
  children,
}: {
  title: string;
  detail: ReactNode;
  done?: boolean;
  /** A gentle ask from Po (rose), not an error: Po needs it before it can answer. */
  ask?: boolean;
  children?: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <span
        aria-hidden
        className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${
          done ? 'border-po-green bg-po-green text-po-bg' : ask ? 'border-po-magenta' : 'border-po-border'
        }`}
      >
        {done ? <CheckIcon className="size-3" /> : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className={`text-base ${done ? 'text-po-dim' : 'text-po-hi'}`}>{title}</span>
        <span className={`text-sm ${ask ? 'text-po-magenta' : 'text-po-dim'}`}>{detail}</span>
      </span>
      {children}
    </li>
  );
}

function NameRow({
  saved,
  synced,
  onSaveName,
  onSaved,
}: {
  saved: string;
  synced: boolean;
  onSaveName: (name: string) => Promise<boolean>;
  onSaved: (name: string) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = t('webDashboard.setup.name', 'What Po calls you');
  if (synced)
    return (
      <Row
        title={title}
        detail={t('webDashboard.setup.nameSynced', 'Set in Global settings, where you can change it.')}
        done={saved !== ''}
      />
    );
  if (draft !== null) {
    const save = async (): Promise<void> => {
      if (draft.trim() === '' || busy) return;
      setBusy(true);
      setFailed(false);
      const ok = await onSaveName(draft);
      setBusy(false);
      if (!ok) {
        setFailed(true);
        return;
      }
      onSaved(draft.trim());
      setDraft(null);
    };
    return (
      <Row
        title={title}
        detail={
          <>
            <Input
              aria-label={title}
              data-testid="setup-name"
              value={draft}
              maxLength={80}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void save();
                if (event.key === 'Escape') setDraft(null);
              }}
              className="mt-1"
            />
            {failed ? (
              <span role="alert" className="mt-1 flex items-start gap-1.5 text-po-text">
                <AlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-po-red" />
                {t('webDashboard.setup.nameFailed', "Couldn't save your name. It's still here, so you can try again.")}
              </span>
            ) : null}
          </>
        }
      >
        <Button variant="outline" size="sm" disabled={busy || draft.trim() === ''} onClick={() => void save()}>
          {busy ? t('webDashboard.common.saving', 'Saving…') : t('webDashboard.common.save', 'Save')}
        </Button>
      </Row>
    );
  }
  return saved === '' ? (
    <Row title={title} detail={t('webDashboard.setup.nameEmpty', 'Po can greet you by name.')}>
      <Button variant="outline" size="sm" data-testid="setup-add-name" onClick={() => setDraft('')}>
        {t('webDashboard.setup.addName', 'Add name')}
      </Button>
    </Row>
  ) : (
    <Row title={title} detail={t('webDashboard.setup.nameSet', 'Po calls you {name}.', { name: saved })} done>
      <Button variant="outline" size="sm" onClick={() => setDraft(saved)}>
        {t('webDashboard.setup.change', 'Change')}
      </Button>
    </Row>
  );
}

/**
 * Finish setting up: what first run left out, in the first chat and on Home. Nothing here blocks Po.
 * Driven by props, so a story can show any state.
 */
export function SetupChecklistView({
  status,
  className = 'mt-2 w-96',
  onConnect,
  onOpenTiers,
  onRetryModels,
  onSaveName,
  onHide,
}: {
  status: SetupStatus;
  /** Width and spacing where it sits; the first chat's narrow card by default. */
  className?: string;
  onConnect: () => void;
  onOpenTiers?: () => void;
  onRetryModels?: () => void;
  onSaveName: (name: string) => Promise<boolean>;
  /** Absent where the checklist goes by itself, as on Home. */
  onHide?: () => void;
}) {
  const t = useT();
  // A name saved here counts at once; the host's copy is only read when the checklist opens.
  const [savedName, setSavedName] = useState<string | null>(null);
  const { model, person } = status;
  const name = savedName ?? person?.name ?? '';
  // A host that keeps no profile for this caller has nowhere to put a name, so that line waits.
  const steps = setupSteps(person ? { ...status, person: { ...person, name } } : status);
  const done = steps.filter((step) => step.done).length;
  return (
    <Panel data-testid="setup-checklist" className={`${className} max-w-full overflow-hidden p-0`}>
      <header className="flex items-center justify-between gap-2 border-b border-po-border-soft py-2 pr-1.5 pl-3">
        <span className="text-sm font-semibold text-po-hi">
          {t('webDashboard.setup.title', 'Finish setting up · {done} of {total} done', {
            done: String(done),
            total: String(steps.length),
          })}
        </span>
        {onHide ? (
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('webDashboard.setup.hide', 'Hide the checklist')}
            data-testid="setup-checklist-hide"
            onClick={onHide}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        ) : null}
      </header>
      <ul className="divide-y divide-po-border-soft">
        {model === null ? (
          <Row title={t('webDashboard.setup.model', 'Model')} detail={t('webDashboard.setup.checking', 'Checking…')} />
        ) : model === 'missing' ? (
          <Row
            title={t('webDashboard.setup.modelMissingTitle', 'Connect a model')}
            detail={t('webDashboard.setup.modelMissing', 'Po needs one before it can answer.')}
            ask
          >
            <Button variant="outline" size="sm" data-testid="setup-connect" onClick={onConnect}>
              {t('webDashboard.setup.connect', 'Connect')}
            </Button>
          </Row>
        ) : model === 'unknown' ? (
          <Row
            title={t('webDashboard.setup.model', 'Model')}
            detail={t('webDashboard.setup.modelUnknown', "Po couldn't check its models just now.")}
          >
            <div className="flex shrink-0 items-center gap-1.5">
              {onRetryModels ? (
                <Button variant="outline" size="sm" data-testid="setup-retry-models" onClick={onRetryModels}>
                  {t('webDashboard.common.tryAgain', 'Try again')}
                </Button>
              ) : null}
              <Button variant="outline" size="sm" onClick={onConnect}>
                {t('webDashboard.setup.open', 'Open')}
              </Button>
            </div>
          </Row>
        ) : (
          <Row
            title={t('webDashboard.setup.modelDone', 'Model connected')}
            detail={t('webDashboard.setup.modelReady', 'Po thinks with {provider}.', { provider: model.provider })}
            done
          />
        )}
        {status.tiersReady !== undefined && (
          <Row
            title={t('webDashboard.settings.modelTiers.title', 'Model tiers')}
            detail={
              status.tiersReady
                ? t('webDashboard.setup.tiersReady', 'All three tiers have a model.')
                : t('webDashboard.setup.tiers', 'Choose a model for Small, Standard and Strong.')
            }
            done={status.tiersReady}
            ask={!status.tiersReady}
          >
            {!status.tiersReady && (
              <Button variant="outline" size="sm" data-testid="setup-tiers" onClick={onOpenTiers}>
                {t('webDashboard.setup.open', 'Open')}
              </Button>
            )}
          </Row>
        )}
        {person ? <NameRow saved={name} synced={person.synced} onSaveName={onSaveName} onSaved={setSavedName} /> : null}
      </ul>
    </Panel>
  );
}

/** The checklist for the first chat of `sessionId`, read from this host each time it opens. */
function useOpenTiers() {
  const navigate = useNavigate();
  return () => void navigate({ to: '/settings/$section', params: { section: 'providers' }, hash: 'model-tiers' });
}

export function SetupChecklist({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate();
  const openTiers = useOpenTiers();
  const status = useSetupStatus();
  const [hidden, setHidden] = useState(() => firstSessionChecklistHidden(sessionId));
  if (hidden) return null;
  return (
    <SetupChecklistView
      status={status}
      onConnect={() =>
        void navigate({ to: '/settings/$section', params: { section: 'providers' }, hash: 'chat-models' })
      }
      onOpenTiers={openTiers}
      onRetryModels={status.retryModels}
      onSaveName={(name) => saveStarterAboutYou(name, '', fetchWithStepUp)}
      onHide={() => {
        hideFirstSessionChecklist(sessionId);
        setHidden(true);
      }}
    />
  );
}

/** The oldest session on this page's own computer, which first run opened: when Po was first used here. */
function firstUseAt(state: SessionsState): number | undefined {
  if (!state.hydrated) return undefined;
  const host = defaultHostId();
  return earliestTime(
    Object.entries(state.byId).flatMap(([id, entry]) =>
      (splitHostId(id)?.hostId ?? host) === host ? [entry.summary.createdAt] : [],
    ),
  );
}

/**
 * Home's checklist: shown while setup is unfinished, gone once every line is done, or once a model is connected
 * and three days have passed since first use. Read from this host each time Home opens; nothing is stored.
 */
export function HomeSetupChecklist({ onConnect }: { onConnect: () => void }) {
  const openTiers = useOpenTiers();
  const read = useSetupStatus();
  const startedAt = useStore(sessionsStore, firstUseAt);
  // A name saved here counts at once, so the card goes as soon as its last line is done.
  const [savedName, setSavedName] = useState<string | null>(null);
  const status = read.person && savedName !== null ? { ...read, person: { ...read.person, name: savedName } } : read;
  // Home asks only once it is sure: nothing while reading, nor when the model list cannot be read.
  if (status.model === null || status.model === 'unknown' || status.person === null) return null;
  if (!setupChecklistVisible(setupSteps(status), startedAt, Date.now())) return null;
  return (
    <SetupChecklistView
      status={status}
      className="w-full"
      onOpenTiers={openTiers}
      onConnect={onConnect}
      onSaveName={async (name) => {
        const saved = await saveStarterAboutYou(name, '', fetchWithStepUp);
        if (saved) setSavedName(name.trim());
        return saved;
      }}
    />
  );
}
