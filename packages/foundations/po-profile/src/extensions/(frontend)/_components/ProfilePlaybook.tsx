import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  FileIcon,
  LoadingState,
  Markdown,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import type { ManagementPlaybook } from '../../../types/profileManagement';
import { playbookBody, type PlaybookSaveResult } from './profilePlaybookTypes';

/** One shared playbook: its Markdown to read, and the whole file to edit at the revision that was read. */
export function ProfilePlaybook({
  reference,
  onRead,
  onSave,
  onClose,
}: {
  reference: string;
  onRead: (reference: string, signal: AbortSignal) => Promise<ManagementPlaybook | undefined>;
  onSave: (reference: string, text: string, revision: string) => Promise<PlaybookSaveResult>;
  onClose: () => void;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<ManagementPlaybook | 'failed'>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Exclude<PlaybookSaveResult, 'saved'>>();
  const read = useRef(onRead);
  read.current = onRead;

  useEffect(() => {
    const abort = new AbortController();
    setLoaded(undefined);
    void read
      .current(reference, abort.signal)
      .catch(() => undefined)
      .then((next) => {
        if (!abort.signal.aborted) setLoaded(next ?? 'failed');
      });
    return () => abort.abort();
  }, [reference, attempt]);

  const playbook = loaded === 'failed' ? undefined : loaded;
  const changed = draft !== undefined && draft !== playbook?.text;
  const reload = () => {
    setFailure(undefined);
    setAttempt((value) => value + 1);
  };
  const save = async () => {
    if (!playbook || draft === undefined) return;
    setSaving(true);
    setFailure(undefined);
    const result = await onSave(reference, draft, playbook.revision).catch(() => 'failed' as const);
    setSaving(false);
    if (result !== 'saved') return setFailure(result);
    setDraft(undefined);
    reload();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // An unsaved draft closes only through Cancel, so a stray click outside never loses it.
        if (!open && !saving && !changed) onClose();
      }}
    >
      <DialogContent width="lg">
        <DialogHeader dismissible={!changed && !saving}>
          <div className="min-w-0">
            <DialogTitle className="break-words">{reference}</DialogTitle>
            <DialogDescription>
              {t('profile.playbook.shared', 'Shared playbook. Changes apply to every profile that uses it.')}
            </DialogDescription>
          </div>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-base leading-relaxed text-po-hi">
          {draft !== undefined ? (
            <Textarea
              aria-label={t('profile.playbook.text', 'Playbook Markdown')}
              className="min-h-[50dvh] w-full font-mono"
              value={draft}
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
            />
          ) : loaded === undefined ? (
            <LoadingState label={t('profile.playbook.loading', 'Loading playbook…')} />
          ) : playbook ? (
            <Markdown text={playbookBody(playbook.text)} />
          ) : (
            <EmptyState
              icon={<FileIcon />}
              tone="error"
              title={t('profile.playbook.loadFailed', 'Could not open this playbook')}
              description={t(
                'profile.playbook.loadFailedHelp',
                'Check that playbooks/{name}.md exists in this workspace.',
                { name: reference },
              )}
              secondaryAction={{ label: t('profile.ui.tryAgain', 'Try again'), onAction: reload }}
            />
          )}
        </div>
        {playbook || draft !== undefined ? (
          <DialogFooter className="flex-wrap items-center">
            {failure ? (
              <p role="alert" className="min-w-0 flex-1 text-sm text-po-red">
                {failure === 'conflict'
                  ? t(
                      'profile.playbook.conflict',
                      'This playbook changed elsewhere. Copy your draft, cancel, then edit the latest version.',
                    )
                  : t('profile.error.save', 'Could not save. Try again.')}
              </p>
            ) : null}
            {draft === undefined ? (
              <Button variant="outline" size="sm" onClick={() => setDraft(playbook?.text)}>
                {t('profile.ui.edit', 'Edit')}
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    setDraft(undefined);
                    reload();
                  }}
                >
                  {t('profile.ui.cancel', 'Cancel')}
                </Button>
                <Button size="sm" disabled={saving || !changed} onClick={() => void save()}>
                  {t('profile.ui.saveChanges', 'Save changes')}
                </Button>
              </>
            )}
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
