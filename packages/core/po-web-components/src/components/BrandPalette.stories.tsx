import { type ThemeConfig, themeCssVariables } from '@agimon-ai/po-theme';
import nordDark from '@agimon-ai/po-theme/themes/po-nord-dark.json' with { type: 'json' };
import bloomLight from '@agimon-ai/po-theme/themes/po-one-light.json' with { type: 'json' };
/*
 * Living reference for the Po Bloom palette and type pair. Po exists to give
 * people inner peace by working for them the way they like, so:
 *   - Jade (primary) means calm and handled: Po's own work, the one action that matters.
 *   - Rose (secondary) means care and personal: your preferences, Po's voice, a gentle ask.
 *     Never urgency; real failures stay red.
 *   - Warm neutrals, one calm sans, copy that reassures.
 * Type: IBM Plex Sans for every word, headings included, with hierarchy from
 * size, weight and ink; JetBrains Mono for literals. The specimen walks the role
 * ladder in docs/architecture.md#type. Both shipped themes render side by side, each
 * scoped to its own wrapper through themeCssVariables.
 */
import type { CSSProperties } from 'react';

import { Badge } from './Badge.tsx';
import { Button } from './Button.tsx';

const SWATCHES = [
  { label: 'primary · selected', className: 'bg-po-selected' },
  { label: 'primary · green', className: 'bg-po-green' },
  { label: 'secondary · magenta', className: 'bg-po-magenta' },
  { label: 'secondary tint', className: 'bg-po-tint-magenta' },
  { label: 'secondary edge', className: 'bg-po-edge-magenta' },
  { label: 'bg', className: 'bg-po-bg' },
  { label: 'panel', className: 'bg-po-panel' },
  { label: 'deep', className: 'bg-po-deep' },
  { label: 'border', className: 'bg-po-border' },
  { label: 'text', className: 'bg-po-text' },
] as const;

const PREFERENCES = ['Short replies', 'Ask before pushing', 'Quiet after 9pm', 'Keep my code style'] as const;

function themed(theme: ThemeConfig): CSSProperties {
  return {
    ...themeCssVariables(theme),
    colorScheme: theme.scheme,
  } as CSSProperties;
}

function Specimen({ theme }: { theme: ThemeConfig }) {
  return (
    <section style={themed(theme)} className="flex flex-1 flex-col gap-6 bg-po-bg p-6 font-sans text-po-text">
      <span className="text-sm font-semibold text-po-dim">{theme.label} · IBM Plex Sans + JetBrains Mono</span>

      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold text-po-hi">Good morning. Everything is handled.</h1>
        <h2 className="text-xl font-semibold text-po-hi">Po finished three tasks overnight</h2>
        <h3 className="text-lg font-semibold text-po-hi">One thing would like your eye, whenever you are ready</h3>
        <p className="text-base font-semibold text-po-hi">Card title · 13 semibold</p>
        <p className="text-lg leading-relaxed">
          Po tidied <span className="text-po-green">two files</span> and kept your style. It saved{' '}
          <span className="text-po-magenta">one question</span> for later instead of interrupting you.
        </p>
        <p className="text-base">Ordinary body · 13 regular</p>
        <p className="text-base font-medium">Label and action · 13 medium</p>
        <p className="text-sm text-po-dim">Help, metadata and times · 12 dim</p>
        <code className="text-sm text-po-teal">pnpm exec nx run po-web:build</code>
      </div>

      <div className="grid grid-cols-5 gap-3">
        {SWATCHES.map((swatch) => (
          <div key={swatch.label} className="flex flex-col gap-1">
            <div className={`h-10 rounded-md border border-po-border-soft ${swatch.className}`} />
            <span className="text-sm text-po-dim">{swatch.label}</span>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary">Let Po handle it</Button>
        <Button variant="secondary">Take a look</Button>
        <Button variant="outline">Not now</Button>
        <Button variant="ghost">More</Button>
        <Badge tone="green">handled</Badge>
        <Badge tone="magenta">when you are ready</Badge>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm font-semibold text-po-dim">Your way</span>
        <div className="flex flex-wrap gap-2">
          {PREFERENCES.map((preference) => (
            <span
              key={preference}
              className="rounded-full border border-po-edge-magenta bg-po-tint-magenta px-3 py-1 text-sm text-po-hi"
            >
              {preference}
            </span>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-1 rounded-lg border border-po-border-soft bg-po-panel p-2">
        <div className="rounded-md bg-po-selected px-3 py-2 font-semibold text-po-on-selected">
          Refactor theme tokens · Po is on it
        </div>
        <div className="rounded-md border-l-2 border-po-magenta bg-po-tint-magenta px-3 py-2 text-po-hi">
          Typography pass · a question saved for you
        </div>
        <div className="rounded-md px-3 py-2 text-po-dim">Docs cleanup · done, nothing needed</div>
      </div>
    </section>
  );
}

const meta = {
  title: 'Design/Brand palette',
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex">
      <Specimen theme={bloomLight as ThemeConfig} />
      <Specimen theme={nordDark as ThemeConfig} />
    </div>
  ),
};
