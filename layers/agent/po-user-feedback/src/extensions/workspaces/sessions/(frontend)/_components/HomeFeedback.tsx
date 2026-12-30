import { useT } from '@agimon-ai/po-core/web';
import { Badge, Panel } from '@agimon-ai/po-web-components';

import { FeedbackQueue } from './FeedbackQueue';
import type { FeedbackQueueProps } from './FeedbackQueue.types';

export function HomeFeedback(props: FeedbackQueueProps) {
  const t = useT();
  if (props.items.length === 0) return null;
  return (
    <Panel className="flex min-w-0 flex-col gap-3 p-4">
      <header className="flex items-center gap-2">
        <h2 className="text-base font-semibold text-po-hi">{t('userFeedback.cards.title', 'Questions')}</h2>
        <Badge>{props.items.length}</Badge>
      </header>
      <FeedbackQueue {...props} />
    </Panel>
  );
}
