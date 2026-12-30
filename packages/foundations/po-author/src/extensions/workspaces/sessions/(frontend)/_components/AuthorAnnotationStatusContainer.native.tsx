import { useT } from '@agimon-ai/po-core/native';
import { useEffect, useState } from 'react';

import { api } from '../../../../../../generated/client.native';
import type { AuthorCaptureView } from '../../../../../types/authorApi';
import { AuthorAnnotationStatus } from './AuthorAnnotationStatus.native';

/** The ledger only changes when the person sends a capture or the agent resolves one, so a slow poll is enough. */
const POLL_MS = 4000;

/** Reads the session's feedback ledger and hands one document's captures to the chips. */
export function AuthorAnnotationStatusContainer({ sessionId, path }: { sessionId: string; path?: string }) {
  const t = useT();
  const [state, setState] = useState<{ captures: readonly AuthorCaptureView[]; error?: string }>({ captures: [] });
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api.session(sessionId).annotations({ signal: controller.signal });
        if (controller.signal.aborted) return;
        setState(
          result.ok
            ? { captures: result.data.captures }
            : { captures: [], error: t('author.ui.annotationStatusUnavailable', 'Annotation status is unavailable.') },
        );
      } catch {
        if (!controller.signal.aborted)
          setState({
            captures: [],
            error: t('author.ui.annotationStatusUnavailable', 'Annotation status is unavailable.'),
          });
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [sessionId, t]);
  const captures = path === undefined ? state.captures : state.captures.filter((capture) => capture.path === path);
  if (state.error === undefined && captures.length === 0) return null;
  return <AuthorAnnotationStatus captures={captures} error={state.error} />;
}
