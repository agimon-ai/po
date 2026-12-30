import { readFileSync } from 'node:fs';

import { TooltipProvider } from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { AdvancedDashboard } from '../../src/extensions/(frontend)/template/_components/AdvancedDashboard';
import { AdvancedLayout } from '../../src/extensions/(frontend)/template/_components/AdvancedLayout';
import { advancedTemplate } from '../../src/extensions/(frontend)/template/_lib/definition';
import type { LayoutProps } from '../../src/extensions/(frontend)/template/_types/layout';

it('renders its conversation views once and requests the existing responsive header controls', () => {
  const props: LayoutProps = {
    view: 'conversation',
    navigationOpen: false,
    desktopActivityOpen: true,
    mobileActivityOpen: false,
    onNavigationOpenChange: () => {},
    onDesktopActivityOpenChange: () => {},
    onMobileActivityOpenChange: () => {},
    rail: templateRailStub().rail,
    slots: {
      header: (options) => {
        expect(options).toEqual({ navigationToggle: 'mobile', activityToggle: 'mobile' });
        return <header>Header</header>;
      },
      notices: <output>Notice</output>,
      content: <article>Conversation</article>,
      composer: <textarea aria-label="message" defaultValue="Draft" />,
      controls: <footer>Controls</footer>,
      activity: null,
    },
  };
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <AdvancedLayout {...props} />
    </TooltipProvider>,
  );
  expect(html.match(/<article>/g)).toHaveLength(1);
  expect(html.match(/<textarea/g)).toHaveLength(1);
  expect(html).toContain('Notice');
  expect(html).toContain('Controls');
  // The regions a person's own CSS and backdrop target; activity is closed here, so it is absent.
  for (const region of ['rail', 'content']) expect(html).toContain(`data-po-region="${region}"`);
  // The composer and controls share the transcript column, whose 960px cap lives in padding so the scrollbar meets the pane edge.
  expect(html).toMatch(
    /data-testid="template-column" class="[^"]*px-\[max\(0\.75rem,calc\(\(100%-min\(100%-1\.5rem,960px\)\)\/2\)\)\]/,
  );
  expect(html).not.toContain('max-w-[960px]');
  expect(advancedTemplate.contractVersion).toBe(3);
  expect(advancedTemplate.app).toBe(AdvancedDashboard);
});

it('forwards host inventories from the dashboard into the settings menu', () => {
  const dashboard = readFileSync('src/extensions/(frontend)/template/_components/AdvancedDashboard.tsx', 'utf8');
  const settings = readFileSync('src/extensions/(frontend)/template/_components/AdvancedSettings.tsx', 'utf8');
  expect(dashboard).toMatch(/<AdvancedSettings\s+homeHosts=\{homeHosts\}/);
  expect(settings).toMatch(/<SettingsMenu\s+hosts=\{homeHosts\}/);
});
