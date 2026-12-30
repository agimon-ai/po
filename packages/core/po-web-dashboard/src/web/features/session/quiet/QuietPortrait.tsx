import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/web';
import { Avatar, AvatarFallback, AvatarImage } from '@agimon-ai/po-web-components';
import type { ComponentProps } from 'react';

import { useActiveSessionMeta } from '../../../stores/sessionsStore';
import type { Timeline } from '../Timeline';
import { WorkingCue } from './WorkingCue';

/** Two letters for an avatar fallback: first letters of two words, or one word's first two characters. */
export function avatarInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  if (words.length > 1) {
    const first = Array.from(words[0] ?? '')[0] ?? '';
    const second = Array.from(words[1] ?? '')[0] ?? '';
    return `${first}${second}`.toUpperCase();
  }
  return Array.from(words[0] ?? '')
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

/** The name a portrait reads as: the reply's profile, else the session's name. */
export function usePortraitLabel(profile?: string): string {
  const t = useT();
  const session = useActiveSessionMeta();
  return profile?.trim() || session?.summary.name?.trim() || t('webDashboard.quiet.untitled', 'Untitled');
}

/** Whether the active session is an assistant or coordinator. */
export function useAssistantPortrait(): boolean {
  const summary = useActiveSessionMeta()?.summary;
  // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
  const isAssistant = summary?.bot !== undefined;
  const isCoordinator = summary?.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
  return summary !== undefined && (isAssistant || isCoordinator);
}

/** The reply's portrait beside a quiet turn; it rings while Po is working. */
export function QuietPortrait({
  identity,
  streaming,
}: ComponentProps<NonNullable<NonNullable<ComponentProps<typeof Timeline>>['replyPortrait']>>) {
  const label = usePortraitLabel(identity?.name?.trim() || identity?.profile);
  const assistant = useAssistantPortrait();
  return (
    <span className="relative inline-flex size-11 shrink-0" data-portrait-shape="circle">
      <Avatar
        aria-label={label}
        className={assistant ? 'size-11 bg-po-panel ring-1 ring-po-edge-green' : 'size-11 bg-po-panel'}
      >
        {identity?.icon ? <AvatarImage className="object-cover" src={identity.icon} alt="" /> : null}
        <AvatarFallback className="bg-po-tint-green text-xs font-semibold text-po-green">
          {avatarInitials(label)}
        </AvatarFallback>
      </Avatar>
      {assistant ? (
        <span
          aria-hidden
          data-testid="assistant-portrait-mark"
          className="absolute -right-0.5 -bottom-0.5 size-3 rounded-sm border-2 border-po-panel bg-po-green"
        />
      ) : null}
      {streaming ? <WorkingCue portrait /> : null}
    </span>
  );
}
