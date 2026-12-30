import type { t as Translate, ToolMessageRenderProps } from '@agimon-ai/po-core/web';

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Where the artifact is going: its file name and the space, Personal when none is named. */
export function artifactMoveSummary(_toolName: string, args: Record<string, unknown>, t: typeof Translate): string {
  const name = asString(args.path).split('/').at(-1) ?? '';
  return `${name || t('artifact.ui.artifactFallback', 'artifact')} → ${asString(args.space) || t('space.ui.personal', 'Personal')}`;
}

/** A settled move's reference and whether the session copy was kept; results recorded before details existed give neither. */
export function artifactMoveDetails(result: ToolMessageRenderProps['result']): {
  reference?: string;
  partial: boolean;
} {
  const details = result?.details;
  if (typeof details !== 'object' || details === null) return { partial: false };
  return {
    reference: 'reference' in details && typeof details.reference === 'string' ? details.reference : undefined,
    partial: 'partial' in details && typeof details.partial === 'string',
  };
}

/** A settled move into a space. The session copy staying behind is said, since the space copy is not the only one. */
export function artifactMoveActivity(
  {
    toolName,
    args,
    result,
    running,
    isError,
  }: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'result' | 'running' | 'isError'>,
  t: typeof Translate,
): string[] {
  if (running || isError || !asString(args.path)) return [];
  return [
    t('artifact.ui.moved', 'Moved {summary}{notice}', {
      summary: artifactMoveSummary(toolName, args, t),
      notice: artifactMoveDetails(result).partial ? t('artifact.ui.copyKept', ' (session copy kept)') : '',
    }),
  ];
}
