import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CopyButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArtifactActions, ArtifactShareResult } from '../../../../../types/artifacts';
import { formatShareExpiry, revealFailureCopy, shareFailureCopy } from '../_lib/artifactPreviewState';
import { fetchArtifactActions, revealArtifact, shareArtifact } from '../_lib/artifactsApi';

const DEFAULT_ACTIONS: ArtifactActions = { reveal: false, share: false };

/** Fetches per-surface action availability once per mounted surface and drops stale responses on session switch. */
export function useArtifactActions(sessionId: string | null): ArtifactActions {
  const [state, setState] = useState<{ sessionId: string | null; actions: ArtifactActions }>({
    sessionId: null,
    actions: DEFAULT_ACTIONS,
  });
  useEffect(() => {
    if (sessionId === null) return;
    const controller = new AbortController();
    void fetchArtifactActions(sessionId, controller.signal).then((actions) => {
      if (!controller.signal.aborted) setState({ sessionId, actions });
    });
    return () => controller.abort();
  }, [sessionId]);
  return state.sessionId === sessionId ? state.actions : DEFAULT_ACTIONS;
}

/** Runs local desktop reveal with sanitized failure state scoped to the active session. */
export function useArtifactReveal(sessionId: string | null) {
  const t = useT();
  const [revealing, setRevealing] = useState<{ sessionId: string; path: string }>();
  const [failure, setFailure] = useState<{ sessionId: string; path: string; text: string }>();
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [sessionId]);

  const reveal = useCallback(
    async (path: string) => {
      if (sessionId === null) return;
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setRevealing({ sessionId, path });
      setFailure(undefined);
      try {
        await revealArtifact(sessionId, path, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) setFailure({ sessionId, path, text: revealFailureCopy(error, t) });
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = null;
          setRevealing(undefined);
        }
      }
    },
    [sessionId, t],
  );

  return {
    revealingPath: revealing?.sessionId === sessionId ? revealing.path : undefined,
    failure: failure?.sessionId === sessionId ? failure : undefined,
    clearFailure: () => setFailure(undefined),
    reveal,
  };
}

/** Confirmation and display dialog for minting one temporary download link. Never persists URLs in stores. */
export function ArtifactShareDialog({
  sessionId,
  path,
  onClose,
}: {
  sessionId: string | null;
  path: string | null;
  onClose: () => void;
}) {
  const t = useT();
  const open = sessionId !== null && path !== null;
  const targetKey = open ? `${sessionId}:${path}` : null;
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [shared, setShared] = useState<{ key: string; result: ArtifactShareResult }>();
  const [error, setError] = useState<{ key: string; text: string }>();
  const controllerRef = useRef<AbortController | null>(null);

  // Abort any in-flight request whenever target changes or dialog unmounts.
  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [targetKey]);

  const pending = targetKey !== null && pendingKey === targetKey;
  const currentShared = shared?.key === targetKey ? shared.result : undefined;
  const currentError = error?.key === targetKey ? error.text : undefined;

  // Clear the minted bearer URL once its expiry passes.
  useEffect(() => {
    if (!currentShared) return;
    const remaining = Math.max(0, currentShared.expiresAt - Date.now());
    const timer = setTimeout(() => setShared(undefined), remaining);
    return () => clearTimeout(timer);
  }, [currentShared]);

  const handleClose = () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setPendingKey(null);
    setShared(undefined);
    setError(undefined);
    onClose();
  };

  const handleCreate = async () => {
    if (sessionId === null || path === null || targetKey === null || pending) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setPendingKey(targetKey);
    setError(undefined);
    try {
      const result = await shareArtifact(sessionId, path, controller.signal);
      if (!controller.signal.aborted) setShared({ key: targetKey, result });
    } catch (err) {
      if (!controller.signal.aborted) setError({ key: targetKey, text: shareFailureCopy(err, t) });
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        setPendingKey(null);
      }
    }
  };

  const name = path?.split('/').at(-1) ?? t('artifact.ui.file', 'file');

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle className="text-base">{t('artifact.ui.shareTitle', 'Share {name}', { name })}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          {currentShared ? (
            <>
              <DialogDescription>
                {t(
                  'artifact.ui.shareCreated',
                  'Anyone with this link can download {name}. Expires at {time} (up to {max} download attempts).',
                  {
                    name,
                    time: formatShareExpiry(currentShared.expiresAt),
                    max: String(currentShared.maxDownloads),
                  },
                )}
              </DialogDescription>
              <div className="flex items-center gap-2 rounded-md border border-po-line bg-po-deep px-2.5 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-po-text">{currentShared.url}</code>
                <CopyButton text={currentShared.url} />
              </div>
            </>
          ) : (
            <DialogDescription>
              {t(
                'artifact.ui.shareWarning',
                'Anyone with the link can download this file. The link expires after 10 minutes or 3 download attempts.',
              )}
            </DialogDescription>
          )}
          {currentError ? (
            <p role="alert" className="text-sm text-po-red">
              {currentError}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
          {currentShared ? (
            <Button size="sm" variant="primary" onClick={handleClose}>
              {t('artifact.ui.done', 'Done')}
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={pending} onClick={handleClose}>
                {t('artifact.ui.cancel', 'Cancel')}
              </Button>
              <Button size="sm" variant="primary" disabled={pending} onClick={() => void handleCreate()}>
                {pending
                  ? t('artifact.ui.shareCreating', 'Creating link...')
                  : t('artifact.ui.shareCreate', 'Create temporary link')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
