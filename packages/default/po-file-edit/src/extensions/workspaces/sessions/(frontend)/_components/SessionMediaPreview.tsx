import { t, useT } from '@agimon-ai/po-core/web';
import { MediaPreview } from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useEffect, useState } from 'react';

import { sessionFileUrl } from '../_lib/filesApi';

/** Media elements cannot issue the encrypted fetch required by remote session files. */
export function SessionMediaPreview({
  src,
  path,
  'data-testid': testId,
}: {
  src: string;
  path: string;
  'data-testid'?: string;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState<{ source: string; url?: string; contentType?: string; error?: string }>();
  useEffect(() => {
    if (src === '') return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      const response = await browserTransport.fetch(src, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok)
        throw new Error(
          t('fileEdit.ui.mediaCouldNotBeLoadedValue1', 'Media could not be loaded ({value1}).', {
            value1: response.status,
          }),
        );
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setLoaded({
        source: src,
        url,
        contentType: (response.headers.get('content-type') ?? blob.type).split(';', 1)[0]?.trim().toLowerCase() ?? '',
      });
    })().catch((error: unknown) => {
      if (!controller.signal.aborted)
        setLoaded({ source: src, error: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      controller.abort();
      if (url !== undefined) URL.revokeObjectURL(url);
    };
  }, [src, t]);
  const current = loaded?.source === src ? loaded : undefined;
  if (current?.url === undefined)
    return (
      <p role={current?.error ? 'alert' : 'status'}>
        {current?.error ?? t('fileEdit.ui.loadingMedia', 'Loading media...')}
      </p>
    );
  return <MediaPreview src={current.url} path={path} contentType={current.contentType} data-testid={testId} />;
}

/** Resolves markdown images beside their document, leaving containment to the host. */
export async function loadMarkdownImage(sessionId: string | null, documentPath: string, path: string) {
  if (sessionId === null) throw new Error(t('fileEdit.ui.theSessionIsUnavailable', 'The session is unavailable.'));
  const directory = documentPath.slice(0, documentPath.lastIndexOf('/') + 1);
  const resolved = path.startsWith('/') ? path : `${directory}${path}`;
  const response = await browserTransport.fetch(sessionFileUrl(sessionId, resolved), { cache: 'no-store' });
  if (!response.ok)
    throw new Error(
      t('fileEdit.ui.imageCouldNotBeLoadedValue1', 'Image could not be loaded ({value1}).', {
        value1: response.status,
      }),
    );
  const url = URL.createObjectURL(await response.blob());
  return { url, dispose: () => URL.revokeObjectURL(url), path: resolved };
}
