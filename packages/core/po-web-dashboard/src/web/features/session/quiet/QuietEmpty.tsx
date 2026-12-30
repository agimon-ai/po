import { useT } from '@agimon-ai/po-core/web';
import { Avatar, AvatarFallback, AvatarImage, Button, EmptyState } from '@agimon-ai/po-web-components';

import { crewPortrait } from '../../../lib/starterPos';

/** A new conversation: the crew member's portrait and two starters that fill the composer. */
export function QuietEmpty({
  profile,
  avatarUrl,
  insertStarter,
}: {
  profile?: { name: string; displayName?: string } | undefined;
  avatarUrl?: string | undefined;
  insertStarter: (example: string) => void;
}) {
  const t = useT();
  const portrait = crewPortrait(profile?.name, 'body', avatarUrl);
  const name = profile?.displayName ?? portrait.name;
  const examples = [
    t('webDashboard.quiet.empty.seaside', 'Plan a weekend by the sea.'),
    t('webDashboard.quiet.empty.dinners', 'Help me plan dinners for the week.'),
  ];
  return (
    <div data-testid="timeline" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6 sm:py-8">
      <div data-testid="elegant-empty" className="m-auto flex w-full max-w-2xl flex-col items-center gap-4">
        <Avatar aria-hidden className="size-20 bg-po-panel">
          <AvatarImage className="object-contain p-1" src={portrait.src} alt="" />
          <AvatarFallback>{name.slice(0, 1)}</AvatarFallback>
        </Avatar>
        <EmptyState
          size="page"
          surface="plain"
          title={t('webDashboard.quiet.empty.help', 'What can I help with?')}
          description={t(
            'webDashboard.quiet.empty.tell',
            'Tell {name} what you’d like to do, or start with an example.',
            {
              name,
            },
          )}
        >
          <div data-testid="timeline-empty" className="flex flex-col gap-2">
            {examples.map((example) => (
              <Button
                key={example}
                className="h-auto min-h-11 whitespace-normal"
                onClick={() => insertStarter(example)}
              >
                {example}
              </Button>
            ))}
          </div>
        </EmptyState>
      </div>
    </div>
  );
}
