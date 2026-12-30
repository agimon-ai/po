import { useT, type TabContribution } from '@agimon-ai/po-core/web';
import { Button, CloseIcon } from '@agimon-ai/po-web-components';
import { closeTransientTab, useTransientTabs, webTabs } from '@agimon-ai/po-web-dashboard';
import { Link } from '@tanstack/react-router';

const tabStyle =
  'inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 border-transparent px-3 font-medium text-po-dim transition-colors hover:text-po-hi aria-[current=page]:border-po-green aria-[current=page]:text-po-hi';

function PluginView({ tab, id, active }: { tab: TabContribution; id: string; active: boolean }) {
  const visible = (tab.useVisible ?? (() => true))(id);
  const count = (tab.useBadge ?? (() => 0))(id);
  if (!visible && !active) return null;
  return (
    <Link
      to="/session/$sessionId/$tabId"
      params={{ sessionId: id, tabId: tab.id }}
      data-testid={`tab-${tab.id}`}
      aria-current={active ? 'page' : undefined}
      className={tabStyle}
    >
      {tab.label}
      {count > 0 && <span className="rounded-full bg-po-rail px-2 py-0.5 font-mono text-xs">{count}</span>}
    </Link>
  );
}

export function DeskTabs({ id, tabId }: { id: string; tabId?: string }) {
  const t = useT();
  const temporary = useTransientTabs(id);
  return (
    <nav
      aria-label={t('template3d.desk.views', 'Conversation views')}
      data-po-window-drag
      className="flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-po-border-soft pl-[var(--po-window-inset-left,0px)] whitespace-nowrap"
    >
      <Link
        to="/session/$sessionId"
        activeOptions={{ exact: true }}
        params={{ sessionId: id }}
        data-testid="tab-conversation"
        aria-current={!tabId ? 'page' : undefined}
        className={tabStyle}
      >
        {t('template3d.desk.chat', 'Chat')}
      </Link>
      {webTabs(id).map((tab) => (
        <PluginView key={tab.id} tab={tab} id={id} active={tabId === tab.id} />
      ))}
      {temporary.map((tab) => (
        <div key={tab.id} className="flex shrink-0 items-center">
          <Link
            to="/session/$sessionId/$tabId"
            params={{ sessionId: id, tabId: tab.id }}
            data-testid={`tab-${tab.id}`}
            title={tab.label}
            aria-current={tabId === tab.id ? 'page' : undefined}
            className={tabStyle}
          >
            <span className="max-w-48 truncate">{tab.label}</span>
          </Link>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('template3d.desk.closeTab', 'Close {label}', { label: tab.label })}
            onClick={() => closeTransientTab(id, tab.id)}
          >
            <CloseIcon size={15} />
          </Button>
        </div>
      ))}
    </nav>
  );
}
