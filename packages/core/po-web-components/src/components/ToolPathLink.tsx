import { useT } from '@agimon-ai/po-core/web';

import { cn } from '../lib/cn';
import { splitDisplayPath } from '../lib/displayPath';

/**
 * The file path in a tool call's header, as a link when something can open it.
 *
 * A read, a write and an edit all put a path in the same place, and a reader
 * who wants to see that file should not have to go looking for it in a file
 * list. Whether the path can be opened is not this component's business: the
 * host resolves it against whatever plugin owns files, and hands the answer
 * down as `onOpen`. Without one the path stays exactly what it was, plain
 * text, because a link that opens nothing is worse than no link.
 */

export interface ToolPathLinkProps {
  path: string;
  /** Opens the file; omitted when nothing installed can show it. */
  onOpen?: () => void;
  className?: string;
  /** Defaults to `tool-path`, which is how a test finds the link inside a call header. */
  'data-testid'?: string;
}

export function ToolPathLink({
  path,
  onOpen,
  className,
  'data-testid': testId = 'tool-path',
  ...props
}: ToolPathLinkProps) {
  const t = useT();
  const { folder, name } = splitDisplayPath(path);
  // The folder gives way first so a long path still shows its filename.
  const parts = (
    <>
      {folder.length > 0 ? <span className="min-w-0 shrink truncate">{folder}</span> : null}
      <span className="max-w-full shrink-0 truncate">{name}</span>
    </>
  );
  if (onOpen === undefined) {
    return (
      <span
        data-slot="tool-path"
        data-testid={testId}
        title={path}
        className={cn(
          'inline-flex max-w-full min-w-0 items-baseline overflow-hidden align-bottom text-po-text',
          className,
        )}
        {...props}
      >
        {parts}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-slot="tool-path"
      data-testid={testId}
      title={t('webComponents.fileLink.open', 'open {path}', { path })}
      onClick={onOpen}
      className={cn(
        'inline-flex min-h-6 max-w-full min-w-0 cursor-pointer items-center overflow-hidden text-left text-po-text hover:text-po-blue hover:underline',
        className,
      )}
      {...props}
    >
      {parts}
    </button>
  );
}
