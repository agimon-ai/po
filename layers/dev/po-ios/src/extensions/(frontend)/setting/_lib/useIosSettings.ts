import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  IosSettingsNotice,
  IosSettingsStatus,
  IosSettingsViewProps,
  IosSettingsTransport,
  IosSettingsInvoker,
} from '../../../../types/iosSettings';
import {
  emptyDraft,
  pendingActivation,
  readSettings,
  rebaseDraft,
  sameDraft,
  settingFieldLabel,
  settingsEdits,
  parseSettingsStatus,
  type SettingsRead,
} from './settingsModel';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match));

export function useIosSettings(
  { request, requestWithStepUp }: IosSettingsTransport,
  invoke: IosSettingsInvoker | undefined,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = english,
): IosSettingsViewProps {
  const [saved, setSaved] = useState<SettingsRead>();
  const [draft, setDraft] = useState(emptyDraft);
  const [status, setStatus] = useState<IosSettingsStatus>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<IosSettingsNotice | undefined>({
    text: t('ios.ui.loadingIOSSettings', 'Loading iOS settings.'),
    tone: 'info',
  });
  const generation = useRef(0);
  const mounted = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const busy = useRef(false);
  const edited = useRef(false);
  const load = useCallback(async () => {
    const run = ++generation.current;
    setLoading(true);
    try {
      let current: IosSettingsStatus | undefined;
      if (invoke) {
        try {
          const reply = await invoke({ mount: { scope: 'host' }, service: 'ios', method: 'settings', input: {} });
          current = parseSettingsStatus(reply);
        } catch {
          /* Config remains editable when inventory is unavailable. */
        }
      }
      const udids = [
        ...new Set([
          ...Object.keys(draftRef.current.availability),
          ...Object.keys(current?.applied?.availability ?? {}),
          ...(current?.phones.map((phone) => phone.udid) ?? []),
        ]),
      ];
      const fresh = await readSettings(request, udids, t);
      if (generation.current !== run) return;
      const hadDraft =
        edited.current && (savedRef.current === undefined || !sameDraft(draftRef.current, savedRef.current.draft));
      const before = savedRef.current?.draft;
      setSaved(fresh);
      setStatus(current);
      setConflict(false);
      if (hadDraft && before) {
        const rebased = rebaseDraft(before, draftRef.current, fresh.draft);
        setDraft(rebased.draft);
        setNotice(
          rebased.hostChanged.length > 0
            ? {
                text: t(
                  'ios.ui.hostSettingsChanged',
                  'Changed on this computer: {fields}. Your other edits are kept.',
                  {
                    fields: rebased.hostChanged.map((key) => settingFieldLabel(key, current, t)).join(', '),
                  },
                ),
                tone: 'warning',
              }
            : { text: t('ios.ui.unsavedChanges', 'Unsaved changes.'), tone: 'warning' },
        );
      } else if (hadDraft) {
        setNotice({ text: t('ios.ui.unsavedChanges', 'Unsaved changes.'), tone: 'warning' });
      } else {
        setDraft(fresh.draft);
        setNotice(
          pendingActivation(fresh.draft, current)
            ? {
                text: t(
                  'ios.ui.savedSettingsArePendingActivationTheActive',
                  'Saved settings are pending activation. The active service has not been restarted.',
                ),
                tone: 'warning',
              }
            : {
                text: t(
                  'ios.ui.savedSettingsMatchTheActiveIOSService',
                  'Saved settings match the active iOS service. Signing has not been checked.',
                ),
                tone: 'info',
              },
        );
      }
    } catch {
      if (generation.current === run) {
        setStatus(undefined);
        setNotice({
          text: t(
            'ios.ui.couldNotReachHostIOSSettingsYour',
            'Could not reach host iOS settings. Your draft is retained. Try again.',
          ),
          tone: 'error',
        });
      }
    } finally {
      if (generation.current === run) setLoading(false);
    }
  }, [request, invoke, t]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      generation.current++;
    };
  }, [load]);
  const dirty = saved !== undefined && !sameDraft(draft, saved.draft);
  const save = async () => {
    if (!saved || busy.current || conflict || loading) return;
    busy.current = true;
    setSaving(true);
    const run = generation.current;
    const before = saved.draft;
    let wrote = false;
    try {
      const edits = settingsEdits(draft, before, t);
      if (!edits.length) return;

      const response = await requestWithStepUp('/api/settings/value', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repoRoot: '', scope: 'host', expectedHash: saved.hash, edits }),
      });
      if (run !== generation.current) return;
      if (response.status === 409) {
        setConflict(true);
        setNotice({
          text: t(
            'ios.ui.settingsChangedOnYourComputerReviewCurrent',
            'Settings changed on your computer. Review current settings before saving again. Your draft is retained.',
          ),
          tone: 'warning',
        });
        return;
      }
      if (!response.ok) {
        setNotice({
          text: t('ios.ui.saveStatus', 'Settings were not saved (Po answered {status}). Your draft is retained.', {
            status: response.status,
          }),
          tone: 'error',
        });
        return;
      }
      wrote = true;
      const fresh = await readSettings(request, Object.keys(draft.availability), t);
      if (run !== generation.current) return;
      setSaved(fresh);
      // Confirm the actual values, not just the write response, before clearing the draft.
      const rebased = rebaseDraft(before, draft, fresh.draft);
      const remaining = settingsEdits(rebased.draft, fresh.draft, t);
      if (remaining.length) {
        setDraft(rebased.draft);
        setConflict(true);
        setNotice({
          text: t(
            'ios.ui.settingsChangedAgainAfterSavingYourDraft',
            'Settings changed again after saving. Your draft is retained. Review current settings.',
          ),
          tone: 'warning',
        });
      } else {
        edited.current = false;
        setDraft(fresh.draft);
        setNotice(
          pendingActivation(fresh.draft, status)
            ? {
                text: t(
                  'ios.ui.savedPendingActivationRestartTheIOSService',
                  'Saved. Pending activation: restart the iOS service explicitly when ready. Saving did not restart it or interrupt leases.',
                ),
                tone: 'warning',
              }
            : {
                text: t(
                  'ios.ui.savedSettingsMatchTheActiveIOSService',
                  'Saved settings match the active iOS service. Signing has not been checked.',
                ),
                tone: 'info',
              },
        );
      }
    } catch (error) {
      if (run === generation.current) {
        if (wrote) setConflict(true);
        setNotice({
          text: wrote
            ? t(
                'ios.ui.theWriteSucceededButCurrentSettingsCould',
                'The write succeeded, but current settings could not be confirmed. Your draft is retained. Review current settings before saving again.',
              )
            : error instanceof Error
              ? error.message
              : t('ios.ui.couldNotSaveSettingsYourDraftIs', 'Could not save settings. Your draft is retained.'),
          tone: 'error',
        });
      }
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  return {
    draft,
    savedDraft: saved?.draft,
    status,
    loading,
    saving,
    dirty,
    conflict,
    notice,
    onChange: (key, value) => {
      edited.current = true;
      setDraft((current) => ({ ...current, [key]: value }));
      setNotice({ text: t('ios.ui.unsavedChanges', 'Unsaved changes.'), tone: 'warning' });
    },
    onSave: () => {
      void save();
    },
    onDiscard: () => {
      edited.current = false;
      if (saved) setDraft(saved.draft);
      setNotice({
        text: t('ios.ui.draftDiscardedSavedSettingsAreUnchanged', 'Draft discarded. Saved settings are unchanged.'),
        tone: 'info',
      });
    },
    onReload: () => {
      if (!busy.current) void load();
    },
  };
}
