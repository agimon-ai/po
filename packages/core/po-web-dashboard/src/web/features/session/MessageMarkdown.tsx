import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  FileIcon,
  Markdown,
  markdownMediaReview,
  ReferenceChip,
  type ReferenceRenderer,
} from '@agimon-ai/po-web-components';
import { memo, useCallback, useMemo, type ComponentProps } from 'react';

import { loadSessionAsset } from '../../lib/sessionAsset';
import { sessionReferenceRenderer } from './SessionMention';

/**
 * A message's markdown, with the files this session changed as links.
 *
 * The host renders the conversation but owns no file panel, so a path in a
 * message can only become a link where a plugin claims it. Clicking one lands
 * in the same transient tab the activity dock opens, rather than a second view
 * of the same file.
 */
export type MessageFileLinkHandler = NonNullable<ComponentProps<typeof Markdown>['onFileLink']>;

export const MessageMarkdown = memo(function MessageMarkdown({
  sessionId,
  onFileLink,
  text,
  slotProps,
}: {
  sessionId: string | null;
  onFileLink: MessageFileLinkHandler;
  text: string;
  /** Lets an opened picture be annotated when the Author mode is installed. */
  slotProps?: WebPluginSlotProps;
}) {
  const t = useT();
  const loadImage = useCallback(
    (path: string) => {
      if (sessionId === null)
        return Promise.reject(new Error(t('webDashboard.session.sessionUnavailable', 'The session is unavailable.')));
      return loadSessionAsset(sessionId, path).then((asset) => ({ ...asset, path }));
    },
    [sessionId, t],
  );
  const renderMediaReview = useMemo(() => markdownMediaReview(slotProps), [slotProps]);
  const renderReference = useMemo<ReferenceRenderer>(() => {
    const sessions = sessionReferenceRenderer(sessionId);
    return (reference, label) => {
      const session = sessions(reference);
      if (session !== undefined) return session;
      // Never the explicit path: a generic file preview would claim `space:` before po-space does.
      const open = onFileLink(reference);
      if (open === undefined) return undefined;
      const path = reference.slice(reference.indexOf(':') + 1);
      return (
        <ReferenceChip
          icon={<FileIcon aria-hidden />}
          label={label ?? (path.split('/').at(-1) || path)}
          reference={`@${reference}`}
          accessibleLabel={label}
          onOpen={open}
        />
      );
    };
  }, [onFileLink, sessionId]);
  return (
    <Markdown
      text={text}
      onFileLink={onFileLink}
      loadImage={loadImage}
      renderMediaReview={renderMediaReview}
      renderReference={renderReference}
    />
  );
});
