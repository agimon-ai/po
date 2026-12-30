import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';

import type { ArtifactScope } from '../../../../../types/artifacts';
import { authorSourceAction } from './authorSourceAction';

type ArtifactTabFactory = (sessionId: string, path: string, scope?: ArtifactScope) => TransientTab;

/** True when `path` names a folder: a trailing slash, or listed files sit under it. */
export function isArtifactFolder(items: readonly { path: string }[], path: string): boolean {
  if (path.endsWith('/')) return true;
  return items.some((item) => item.path.startsWith(`${path}/`));
}

/**
 * Author's tab for one session file reference (`artifact:<path>` or `temporary:<path>`): its canvas tab first, then
 * its plain tab. A kind Author can't open (a PDF, a video on native) throws; that yields `undefined` so the caller
 * falls back to the Artifacts viewer.
 */
export function authorArtifactTab(
  props: Pick<WebPluginSlotProps, 'sessionId'> & Partial<Pick<WebPluginSlotProps, 'slotData'>>,
  reference: string,
  options: { canvasOnly?: boolean } = {},
): TransientTab | undefined {
  const sessionId = props.sessionId;
  if (sessionId === null) return undefined;
  const author = authorSourceAction(props);
  if (author === undefined) return undefined;
  try {
    const canvas = props.slotData
      ? author.createCanvasTab?.({ sessionId, path: reference }, props.slotData)
      : undefined;
    if (canvas !== undefined || options.canvasOnly) return canvas;
    return author.createTab({ sessionId, path: reference });
  } catch {
    return undefined;
  }
}

/** Open supported artifacts in Author when installed, else in the Artifacts viewer `artifactTab` builds. */
export function openArtifact(
  props: WebPluginSlotProps,
  path: string,
  scope: ArtifactScope,
  artifactTab: ArtifactTabFactory,
): void {
  if (props.sessionId === null) return;
  if (scope === 'temporary') {
    const tab = authorArtifactTab(props, `temporary:${path}`, { canvasOnly: true });
    props.openTransientTab(tab ?? artifactTab(props.sessionId, path, scope));
    return;
  }
  if (scope !== 'artifacts') {
    props.openTransientTab(artifactTab(props.sessionId, path, scope));
    return;
  }
  props.openTransientTab(authorArtifactTab(props, `artifact:${path}`) ?? artifactTab(props.sessionId, path));
}
