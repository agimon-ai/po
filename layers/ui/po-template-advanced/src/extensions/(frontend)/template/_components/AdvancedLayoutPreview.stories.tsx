import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { AdvancedLayoutPreview } from './AdvancedLayoutPreview';

const meta = {
  title: 'Templates/Advanced/Layout preview',
  component: AdvancedLayoutPreview,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** The miniature at the size the settings picker draws it, in each built-in theme. */
function Frame({ theme }: { theme: string }) {
  return (
    <div style={themeCssVariables(builtinTheme(theme)!) as CSSProperties} className="bg-po-bg p-4">
      <div className="aspect-video w-72 overflow-hidden rounded border border-po-border-soft bg-po-bg">
        <AdvancedLayoutPreview />
      </div>
    </div>
  );
}

export const Playground = {
  render: () => (
    <div className="flex">
      <Frame theme="po-one-light" />
      <Frame theme="po-nord-dark" />
    </div>
  ),
};
