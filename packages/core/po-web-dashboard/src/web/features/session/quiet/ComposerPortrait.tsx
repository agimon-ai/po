import { useT } from '@agimon-ai/po-core/web';
import { Avatar, AvatarFallback, AvatarImage } from '@agimon-ai/po-web-components';

import { ActiveSessionRole } from '../../../components/SessionRolePeek';
import { useActiveSession } from '../../../stores/sessionStore';
import { avatarInitials, useAssistantPortrait, usePortraitLabel } from './QuietPortrait';

/** The small portrait in a quiet composer; it rings while the session runs. */
export function ComposerPortrait({
  profile,
  icon,
  embedded,
  caption,
}: {
  caption?: import('react').ReactNode;
  profile?: string;
  icon?: string;
  embedded?: boolean;
}) {
  const t = useT();
  const working = useActiveSession(({ lifecycle, streaming }) =>
    lifecycle ? lifecycle.operation?.kind === 'run' && lifecycle.operation.status !== 'aborting' : streaming,
  );
  const label = usePortraitLabel(profile);
  const assistant = useAssistantPortrait();
  return (
    <span
      data-testid="composer-destination"
      className={
        embedded
          ? 'inline-flex shrink-0'
          : caption
            ? 'inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-po-text'
            : 'inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-po-text'
      }
    >
      <span
        data-portrait-shape="circle"
        className={`relative inline-flex shrink-0 size-8 items-center justify-center bg-po-tint-green rounded-full${assistant ? ' ring-1 ring-po-edge-green' : ''}`}
      >
        <Avatar aria-hidden className="size-6">
          {icon ? <AvatarImage className="object-contain" src={icon} alt="" /> : null}
          <AvatarFallback className="bg-po-tint-green text-xs font-semibold text-po-green">
            {avatarInitials(label)}
          </AvatarFallback>
        </Avatar>
        {working ? (
          <span
            role="status"
            className={`absolute inset-0 rounded-full border-2 border-transparent border-t-po-green motion-safe:animate-spin`}
          >
            <span className="sr-only">{t('webDashboard.quiet.working', 'Po is working')}</span>
          </span>
        ) : null}
      </span>
      {!embedded && (
        <span className="flex min-w-0 flex-col items-start leading-tight">
          <ActiveSessionRole fallback={t('webDashboard.sessionKind.assistant', 'Assistant')} />
          {caption}
        </span>
      )}
    </span>
  );
}
