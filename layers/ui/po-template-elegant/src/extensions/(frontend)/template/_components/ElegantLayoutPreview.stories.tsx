import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { ElegantLayoutPreview } from './ElegantLayoutPreview';

const meta = {
  title: 'Templates/Elegant/Layout preview',
  component: ElegantLayoutPreview,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** The miniature at the size the settings picker draws it, in each built-in theme. */
function Frame({ theme }: { theme: string }) {
  return (
    <div style={themeCssVariables(builtinTheme(theme)!) as CSSProperties} className="bg-po-bg p-4">
      <div className="aspect-video w-72 overflow-hidden rounded border border-po-border-soft bg-po-bg">
        <ElegantLayoutPreview />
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
