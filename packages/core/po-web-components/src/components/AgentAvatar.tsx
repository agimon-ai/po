import { useT } from '@agimon-ai/po-core/web';

import { SparklesIcon, UsersIcon } from '../icons/icons';
import type { DotTone } from '../types/tone';
import { Avatar, AvatarFallback, AvatarImage } from './Avatar';
import { Dot } from './Dot';

/** How an agent is doing, as the avatar's corner dot shows it. */
export type AgentState = 'running' | 'waiting' | 'done' | 'failed';

/** One letter for a first name, two for a hyphenated agent name (`po-developer` is PD). */
export function agentInitials(name: string): string {
  return name
    .split(/[-_.\s()[\]]+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
}

const TINTS = [
  'bg-po-tint-green',
  'bg-po-tint-teal',
  'bg-po-tint-blue',
  'bg-po-tint-cyan',
  'bg-po-tint-yellow',
  'bg-po-tint-violet',
] as const;

const STATE_DOT: Readonly<Record<AgentState, DotTone>> = {
  running: 'green',
  waiting: 'yellow',
  done: 'neutral',
  failed: 'red',
};

/** Pixel sides: `sm` 24, `md` 32, `lg` 40, `xl` 44. */
export type AgentAvatarSize = 'sm' | 'md' | 'lg' | 'xl';

const SIZE_CLASS: Readonly<Record<AgentAvatarSize, string>> = {
  sm: 'size-6',
  md: 'size-8',
  lg: 'size-10',
  xl: 'size-11',
};

/** Which assistant mark a face carries; a coordinator is an assistant that leads its workspace. */
export type AssistantKind = 'assistant' | 'coordinator';

/**
 * The corner badge that tells an assistant from a one-off session: sparkles for an
 * assistant, people for a coordinator. Decorative; the avatar's label names the role.
 */
export function AssistantMark({ kind, className = '' }: { kind: AssistantKind; className?: string }) {
  const Icon = kind === 'coordinator' ? UsersIcon : SparklesIcon;
  return (
    <span
      aria-hidden
      data-testid="assistant-mark"
      data-kind={kind}
      className={`inline-flex size-3.5 items-center justify-center rounded-full bg-po-panel text-po-green ring-1 ${
        kind === 'coordinator' ? 'ring-po-selected' : 'ring-po-edge-green'
      } ${className}`}
    >
      <Icon className="size-2.5" />
    </span>
  );
}

function tintFor(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return TINTS[hash % TINTS.length] ?? TINTS[0];
}

/**
 * An agent's face: its initials on a tint fixed by `seed`, with its state as a corner dot. An `image`
 * replaces the initials once it loads; pass only inline `data:` URLs so rendering never reaches a host.
 * An `assistant` or `coordinator` reads as a jade circle with an AssistantMark; a `dormant` one shows a
 * hollow yellow dot in place of its state.
 */
export function AgentAvatar({
  name,
  seed = name,
  image,
  state,
  size = 'md',
  assistant = false,
  coordinator = false,
  dormant = false,
}: {
  name: string;
  seed?: string;
  image?: string;
  state?: AgentState;
  size?: AgentAvatarSize;
  /** A persistent assistant rather than a one-off session. */
  assistant?: boolean;
  /** The workspace's coordinator assistant; implies `assistant`. */
  coordinator?: boolean;
  /** Asleep between wake periods. */
  dormant?: boolean;
}) {
  const t = useT();
  const stateLabels: Readonly<Record<AgentState, string>> = {
    running: t('webComponents.agentAvatar.running', 'running'),
    waiting: t('webComponents.agentAvatar.waiting', 'waiting'),
    done: t('webComponents.agentAvatar.done', 'done'),
    failed: t('webComponents.agentAvatar.failed', 'failed'),
  };
  const kind: AssistantKind | undefined = coordinator ? 'coordinator' : assistant ? 'assistant' : undefined;
  const who =
    kind === 'coordinator'
      ? t('webComponents.agentAvatar.coordinatorLabel', '{name}, coordinator assistant', { name })
      : kind === 'assistant'
        ? t('webComponents.agentAvatar.assistantLabel', '{name}, assistant', { name })
        : name;
  const shownState = dormant
    ? t('webComponents.agentAvatar.dormant', 'dormant')
    : state
      ? stateLabels[state]
      : undefined;
  const face = kind
    ? `bg-po-tint-green ring-1 ${kind === 'coordinator' ? 'ring-po-selected' : 'ring-po-edge-green'}`
    : tintFor(seed);
  return (
    <span
      role="img"
      aria-label={
        shownState ? t('webComponents.agentAvatar.label', '{name}, {state}', { name: who, state: shownState }) : who
      }
      data-testid="agent-avatar"
      data-shape="circle"
      className="relative inline-flex shrink-0"
    >
      <Avatar className={`${SIZE_CLASS[size]} ${face}`}>
        {image ? <AvatarImage src={image} alt="" /> : null}
        <AvatarFallback className={`text-sm ${kind ? 'text-po-green' : 'text-po-hi'}`}>
          {agentInitials(name)}
        </AvatarFallback>
      </Avatar>
      {kind ? <AssistantMark kind={kind} className="absolute -top-1 -right-1" /> : null}
      {dormant ? (
        <span
          aria-hidden
          data-testid="agent-avatar-dormant"
          className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-po-panel ring-2 ring-po-yellow"
        />
      ) : state ? (
        <Dot
          tone={STATE_DOT[state]}
          size="md"
          pulse={state === 'running'}
          className="absolute -right-0.5 -bottom-0.5 ring-2 ring-po-panel"
        />
      ) : null}
    </span>
  );
}
