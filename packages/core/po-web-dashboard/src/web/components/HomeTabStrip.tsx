import { useT } from '@agimon-ai/po-core/web';
import { Button, NavTabBadge, TabsList, TabsTrigger } from '@agimon-ai/po-web-components';

import { HOME_TODAY_TAB, type HomeTabEntry } from '../lib/homeTabs';

/** Today first, then the tabs plugins add, then those assistants filled. Needs a Tabs root above. There is no edit mode: the person asks. */
export function HomeTabStrip({
  tabs,
  waiting,
  onAsk,
}: {
  tabs: readonly Pick<HomeTabEntry, 'key' | 'label'>[];
  waiting: number;
  /** Absent when no computer can save tabs yet. */
  onAsk?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border-soft pb-3">
      <TabsList aria-label={t('webDashboard.home.tabs.label', 'Home tabs')} className="flex-wrap">
        <TabsTrigger value={HOME_TODAY_TAB}>
          {t('webDashboard.home.today', 'Today')}
          {waiting > 0 ? <NavTabBadge ask>{waiting}</NavTabBadge> : null}
        </TabsTrigger>
        {tabs.map(({ key, label }) => (
          <TabsTrigger key={key} value={key}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      {onAsk ? (
        <Button variant="ghost" size="sm" onClick={onAsk}>
          {t('webDashboard.home.tabs.ask', 'Ask Po to change Home')}
        </Button>
      ) : null}
    </div>
  );
}
