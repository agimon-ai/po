import type { t as Translate, ToolMessageRenderProps } from '@agimon-ai/po-core/web';

const ACTIVITY_CHARS = 72;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > ACTIVITY_CHARS ? `${flat.slice(0, ACTIVITY_CHARS - 1)}…` : flat;
}

/** What the memory call is about: the entry's title, or the id a forget names. */
export function memorySummary(toolName: string, args: Record<string, unknown>, t: typeof Translate): string {
  const subject = toolName === 'memory.forget' ? asString(args.id) : asString(args.title);
  return subject && args.scope === 'user'
    ? t('profile.memory.userSummary', '{subject} (user {person})', { subject, person: asString(args.person) })
    : subject;
}

/** A settled write or forget, as the person would say it. Reads are not recorded, so they never reach here. */
export function memoryActivity(
  { toolName, args, running, isError }: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'running' | 'isError'>,
  t: typeof Translate,
): string[] {
  if (running || isError) return [];
  const subject = clip(memorySummary(toolName, args, t));
  if (!subject) return [];
  if (toolName === 'memory.forget') return [t('profile.memory.forgot', 'Forgot memory {subject}', { subject })];
  return [
    asString(args.id)
      ? t('profile.memory.updated', 'Updated memory "{subject}"', { subject })
      : t('profile.memory.remembered', 'Remembered memory "{subject}"', { subject }),
  ];
}
