import { Badge, Button, EmptyState, Panel, PanelBody, PanelHeader } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

const meta = { title: 'Web/ObjectivesDesign', tags: ['style-system', 'mockup'] };
export default meta;

/** Po draws the list, the frame and the decision. Everything inside the frame is the assistant's own HTML. */
interface Page {
  readonly id: string;
  readonly title: string;
  readonly by: string;
  readonly at: string;
}

const pages: readonly Page[] = [
  { id: 'week', title: 'Sales this week', by: 'Mira, Director of Sales', at: 'Today 08:00' },
  { id: 'kept', title: 'Why customers stay', by: 'Noor, Support lead', at: 'Yesterday 17:10' },
];

const Frame = ({ children, narrow = false }: { children: ReactNode; narrow?: boolean }) => (
  <main className="min-h-screen w-screen bg-po-bg p-6 text-po-text">
    <div className={'mx-auto grid gap-4 ' + (narrow ? 'max-w-md' : 'max-w-4xl')}>{children}</div>
  </main>
);

const Tile = ({ children }: { children: ReactNode }) => (
  <Panel>
    <PanelHeader>
      <span className="flex-1 text-base font-semibold text-po-hi">Objectives</span>
    </PanelHeader>
    <PanelBody>{children}</PanelBody>
  </Panel>
);

const Row = ({ title, detail, badge }: { title: string; detail: string; badge?: ReactNode }) => (
  <li>
    <Button variant="ghost" className="h-auto w-full justify-start gap-3 px-2 py-2 text-left">
      <span className="grid min-w-0 flex-1">
        <span className="truncate text-base font-semibold text-po-hi">{title}</span>
        <span className="truncate text-sm font-normal text-po-dim">{detail}</span>
      </span>
      {badge}
    </Button>
  </li>
);

const PageRows = () => pages.map(({ id, title, by, at }) => <Row key={id} title={title} detail={by + ' · ' + at} />);

export const HomeTile = {
  render: () => (
    <Frame narrow>
      <Tile>
        <ul className="grid gap-1">
          <Row
            title="Raise the target for Mira?"
            detail="Asked by Mira · Monday 09:12"
            badge={<Badge tone="magenta">Needs you</Badge>}
          />
          <PageRows />
        </ul>
      </Tile>
    </Frame>
  ),
};

export const HomeTileStates = {
  render: () => (
    <Frame narrow>
      <Tile>
        <EmptyState
          size="compact"
          surface="plain"
          title="No pages yet"
          description="Ask an assistant to show you what matters. It decides how to present it."
        />
      </Tile>
      <Tile>
        <p className="text-sm text-po-dim">Studio Mac is offline. Pages open again when it is back.</p>
      </Tile>
      <Tile>
        <EmptyState
          size="compact"
          surface="plain"
          tone="error"
          title="Couldn't load objectives"
          description="Nothing was changed."
          action={{ label: 'Try again', onAction: () => undefined }}
        />
      </Tile>
    </Frame>
  ),
};

/** Two samples that share nothing, because the layout belongs to the assistant. */
const WEEK = `<style>body{font:15px system-ui;margin:24px;background:#fff;color:#1c2430}h1{font-size:44px;margin:0}
p{margin:4px 0 20px;color:#5b6675}.r{display:flex;gap:12px;align-items:center;margin:10px 0}.r b{width:64px}
.b{height:14px;border-radius:7px;background:#2f7d5b}</style><h1>6 of 10</h1><p>proven follow-ups, four days left</p>
<div class="r"><b>Mira</b><div class="b" style="width:52%"></div>4</div>
<div class="r"><b>Noor</b><div class="b" style="width:26%;background:#b8475a"></div>2, waiting for a price list</div>`;
const KEPT = `<style>body{font:17px/1.6 Georgia,serif;margin:32px;background:#fbf7ef;color:#3b3226}td{padding:6px 18px 6px 0}</style>
<h2>They stay when someone calls back the same day.</h2><p>I compared every customer who left in December.</p>
<table><tr><td>Called back same day</td><td><b>97% stayed</b></td></tr><tr><td>Called back later</td><td><b>81% stayed</b></td></tr>
<tr><td>No call recorded</td><td>unknown, 6 customers</td></tr></table>`;

function PageFrame({ page, html }: { page: Page; html: string }) {
  return (
    <Panel>
      <PanelHeader>
        <Button variant="ghost" size="sm" className="-ml-2">
          Back
        </Button>
        <span className="grid min-w-0 flex-1 py-1.5">
          <span className="truncate text-base font-semibold text-po-hi">{page.title}</span>
          <span className="truncate text-sm text-po-dim">
            Made by {page.by} · {page.at}
          </span>
        </span>
      </PanelHeader>
      <iframe sandbox="" title={page.title} srcDoc={html} className="block h-72 w-full border-0" />
    </Panel>
  );
}

export const AssistantPage = {
  render: () => (
    <Frame>
      <PageFrame page={pages[0]!} html={WEEK} />
      <PageFrame page={pages[1]!} html={KEPT} />
    </Frame>
  ),
};

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid gap-0.5 py-2.5">
    <dt className="text-sm text-po-dim">{label}</dt>
    <dd className="text-base text-po-text">{children}</dd>
  </div>
);

export const Decision = {
  render: () => (
    <Frame narrow>
      <Panel>
        <PanelHeader>
          <span className="grid flex-1 gap-0.5 py-2">
            <span className="text-base font-semibold text-po-hi">Raise the target for Mira?</span>
            <span className="text-sm text-po-dim">Verified follow-ups, sales team. Asked by Mira on Monday 09:12.</span>
          </span>
        </PanelHeader>
        <PanelBody>
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded border border-po-border p-3">
              <span className="block text-sm text-po-dim">Now</span>
              <span className="text-lg font-semibold text-po-hi tabular-nums">6 a week</span>
            </div>
            <div className="rounded border border-po-green p-3">
              <span className="block text-sm text-po-dim">If you approve</span>
              <span className="text-lg font-semibold text-po-hi tabular-nums">12 a week</span>
            </div>
          </div>
          <dl className="divide-y divide-po-border-soft">
            <Fact label="Why">Twice as many customers asked for a call this week.</Fact>
            <Fact label="Evidence">14 call requests in the booking list, copied Monday 09:10.</Fact>
            <Fact label="Who it affects">Mira, and the organization target above it.</Fact>
            <Fact label="Why it is yours">The sales lead may raise a target by up to 20%. This is 100%.</Fact>
            <Fact label="To undo it">Change the target back. Results already counted stay.</Fact>
          </dl>
          <div className="flex gap-2 pt-1">
            <Button variant="primary">Approve</Button>
            <Button variant="outline">Decline</Button>
          </div>
          <p className="pt-2 text-sm text-po-dim">No answer changes nothing. It waits here until you decide.</p>
        </PanelBody>
      </Panel>
    </Frame>
  ),
};
