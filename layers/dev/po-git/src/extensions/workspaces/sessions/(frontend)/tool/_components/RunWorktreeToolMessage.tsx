import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  StatusBadge,
  toolTone,
} from '@agimon-ai/po-web-components';

/** The branch the tool's own result names, which reads better than the opaque worktree id the call passed. */
function resultBranch(details: unknown): string | undefined {
  if (typeof details !== 'object' || details === null || !('records' in details)) return undefined;
  const [record] = Array.isArray(details.records) ? (details.records as unknown[]) : [];
  return typeof record === 'object' && record !== null && 'branch' in record && typeof record.branch === 'string'
    ? record.branch
    : undefined;
}

export function RunWorktreeToolMessage({ args, output, running, isError, result }: ToolMessageRenderProps) {
  return (
    <RunWorktreeToolMessageView
      action={typeof args.action === 'string' ? args.action : ''}
      subject={
        typeof args.branch === 'string'
          ? args.branch
          : (resultBranch(result?.details) ?? (typeof args.id === 'string' ? args.id : ''))
      }
      output={output}
      running={running}
      isError={isError}
    />
  );
}
export function RunWorktreeToolMessageView({
  action,
  subject = '',
  output = '',
  running = false,
  isError = false,
  defaultExpanded = false,
}: {
  action: string;
  subject?: string;
  output?: string;
  running?: boolean;
  isError?: boolean;
  defaultExpanded?: boolean;
}) {
  const t = useT();
  const VERBS: Readonly<Record<string, [string, string, string]>> = {
    spawn_worktree: [
      t('git.tool.isCreating', 'is creating'),
      t('git.tool.created', 'created'),
      t('git.tool.create', 'create'),
    ],
    close_worktree: [
      t('git.tool.isClosing', 'is closing'),
      t('git.tool.closed', 'closed'),
      t('git.tool.close', 'close'),
    ],
    list: [t('git.tool.isListing', 'is listing'), t('git.tool.listed', 'listed'), t('git.tool.list', 'list')],
    status: [t('git.tool.isChecking', 'is checking'), t('git.tool.checked', 'checked'), t('git.tool.check', 'check')],
    merge: [t('git.tool.isMerging', 'is merging'), t('git.tool.merged', 'merged'), t('git.tool.merge', 'merge')],
    prune: [t('git.tool.isPruning', 'is pruning'), t('git.tool.pruned', 'pruned'), t('git.tool.prune', 'prune')],
    send: [
      t('git.tool.isMessaging', 'is messaging'),
      t('git.tool.messaged', 'messaged'),
      t('git.tool.message', 'message'),
    ],
    messages: [
      t('git.tool.isReadingMessagesFrom', 'is reading messages from'),
      t('git.tool.readMessagesFrom', 'read messages from'),
      t('git.tool.readMessagesFrom', 'read messages from'),
    ],
  };
  const tone = toolTone({ running, isError });
  const verbs = VERBS[action] ?? [
    t('git.tool.isRunning', 'is running'),
    t('git.tool.finished', 'finished'),
    t('git.tool.run', 'run'),
  ];
  const rows =
    action === 'list'
      ? output
          .split('\n')
          .map((line) => line.split(/\s{2,}/))
          .filter((parts) => parts.length >= 3)
      : [];
  const listingCount = output.match(/^(\d+) worktree/);
  // The tool's refusal speaks to the model ("pass force: true"); the card says what is wrong, and Details keeps the rest.
  const failure = /uncommitted|dirty/i.test(output)
    ? t('git.tool.hasUncommittedChanges', 'the worktree has uncommitted changes')
    : output.split('\n')[0];
  return (
    <MessageItem tone={tone} expandable={output.trim().length > 0} defaultExpanded={defaultExpanded}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('git.tool.worktree', 'worktree')}>
            <span className="min-w-0 truncate text-po-text">
              {isError && !running
                ? t('git.tool.couldNot', 'could not {action}', { action: verbs[2] })
                : verbs[running ? 0 : 1]}{' '}
              {action === 'list' && !running && !isError ? (
                Number(listingCount?.[1] ?? rows.length) === 1 ? (
                  t('git.tool.worktreeCountOne', '{count} worktree', { count: listingCount?.[1] ?? rows.length })
                ) : (
                  t('git.tool.worktreeCount', '{count} worktrees', { count: listingCount?.[1] ?? rows.length })
                )
              ) : subject ? (
                <span className="font-mono">{subject}</span>
              ) : (
                t('git.tool.worktrees', 'worktrees')
              )}
              {running ? '...' : isError && failure ? `: ${failure}` : ''}
            </span>
          </MessageItemHeader>
          {expanded && (
            <MessageItemBody>
              {rows.length > 0 && !isError ? (
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-po-border-soft">
                      <th className="pb-2 font-medium">{t('git.ui.branch', 'Branch')}</th>
                      <th className="pb-2 font-medium">{t('git.ui.path', 'Path')}</th>
                      <th className="pb-2 font-medium">{t('git.ui.status', 'Status')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((parts, i) => {
                      const real = parts.length >= 5;
                      const status = parts[2];
                      return (
                        <tr key={i} className="border-b border-po-border-soft">
                          <td className="py-3 pr-3 font-mono text-po-text">
                            {real ? parts[1] : parts[0]}
                            {real && <span className="mt-1 block text-po-dim">{parts[0]}</span>}
                          </td>
                          <td className="py-3 pr-3 font-mono text-po-dim">
                            {real ? parts.slice(4).join('  ') : parts[1]}
                          </td>
                          <td>
                            {status === 'orphaned' ? (
                              <Badge tone="yellow" size="xs">
                                {t('git.ui.orphaned', 'Orphaned')}
                              </Badge>
                            ) : (
                              <StatusBadge tone={status === 'unowned' ? 'info' : 'ok'} size="xs">
                                {/* The tool prints statuses lowercase; a badge is sentence case. */}
                                <span className="inline-block first-letter:uppercase">{status}</span>
                              </StatusBadge>
                            )}
                            {real && <span className="ml-2 text-po-dim">{parts[3]}</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <pre className={`whitespace-pre-wrap font-mono text-sm ${isError ? 'text-po-red' : 'text-po-dim'}`}>
                  {output}
                </pre>
              )}
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}
