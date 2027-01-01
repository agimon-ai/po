import type { HomeTabView, HomeWidgetContent } from '@agimon-ai/po-core/sessionProtocol';
import { useT } from '@agimon-ai/po-core/web';
import { AgentAvatar, EmptyState, Progress } from '@agimon-ai/po-web-components';

import { homeWidgetTime } from '../lib/homeTabs';
import { DashboardTileGrid } from './DashboardTileGrid';

function Content({ content }: { content: HomeWidgetContent }) {
  switch (content.type) {
    case 'text':
      return <p className="whitespace-pre-wrap break-words">{content.text}</p>;
    case 'list':
      return (
        <ul className="flex flex-col gap-3">
          {content.rows.map((row, index) => (
            <li key={index} className="flex min-w-0 items-center gap-3">
              {row.agent ? <AgentAvatar name={row.agent} size="sm" /> : null}
              <div className="min-w-0 flex-1">
                <p className="break-words font-medium text-po-hi">{row.title}</p>
                {row.detail ? <p className="break-words text-sm text-po-dim">{row.detail}</p> : null}
              </div>
              {row.at ? <span className="shrink-0 text-sm text-po-dim tabular-nums">{row.at}</span> : null}
            </li>
          ))}
        </ul>
      );
    case 'progress':
      return (
        <>
          <p className="break-words text-xl font-semibold text-po-hi">{content.label}</p>
          <Progress aria-label={content.label} value={content.percent} />
        </>
      );
    case 'stats':
      return (
        <dl className="grid grid-cols-2 gap-3">
          {content.stats.map((stat, index) => (
            <div key={index} className="flex min-w-0 flex-col-reverse">
              <dt className="break-words text-sm text-po-dim">{stat.label}</dt>
              <dd className="break-words text-xl font-semibold text-po-hi tabular-nums">{stat.value}</dd>
            </div>
          ))}
        </dl>
      );
  }
}

/** One tab an assistant filled. Each widget says who wrote it and when, so old content is visible. */
export function HomeTabWidgets({ tab }: { tab: HomeTabView }) {
  const t = useT();
  if (tab.widgets.length === 0)
    return (
      <EmptyState
        title={t('webDashboard.home.tabs.emptyTitle', 'Nothing in {tab} yet', { tab: tab.title })}
        description={t(
          'webDashboard.home.tabs.emptyDescription',
          'Tell Po what you want to see here and it will fill this tab.',
        )}
      />
    );
  return (
    <DashboardTileGrid
      tiles={tab.widgets.map(({ id, title, column, content, updatedAt, updatedBy }) => ({
        id,
        title,
        column,
        body: (
          <div className="flex flex-col gap-3">
            <Content content={content} />
            <p className="text-sm text-po-dim">
              {updatedBy
                ? t('webDashboard.home.tabs.updatedBy', 'Updated by {name}, {time}', {
                    name: updatedBy,
                    time: homeWidgetTime(updatedAt),
                  })
                : t('webDashboard.home.tabs.updated', 'Updated {time}', { time: homeWidgetTime(updatedAt) })}
            </p>
          </div>
        ),
      }))}
    />
  );
}
