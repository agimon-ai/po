import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { BambooInk } from './BambooInk';

const meta = { title: 'Backdrops/Bamboo', component: BambooInk, tags: ['style-system', 'mockup'] };
export default meta;

type Scheme = 'light' | 'dark';

/** A themed frame of a fixed shape, so each story shows how the painting adapts to that screen. */
function Frame({ scheme, width = '100vw', height = '100vh' }: { scheme: Scheme; width?: string; height?: string }) {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  const style = { ...(theme ? themeCssVariables(theme) : {}), colorScheme: scheme, width, height } as CSSProperties;
  return (
    <div className="grid h-screen w-screen place-items-center bg-po-rail">
      <div className="relative overflow-hidden" style={style}>
        <BambooInk still />
      </div>
    </div>
  );
}

/** Day, in Po Bloom, at the painting's own 16:10: the three layers reassemble into the approved painting. */
export const Playground = { render: () => <Frame scheme="light" /> };

/** Night, in Po Nord: Po asleep under the moon, with fireflies. */
export const Night = { render: () => <Frame scheme="dark" /> };

/** 21:9: empty silk opens in the middle, the corners keep their size. */
export const Ultrawide = { render: () => <Frame scheme="light" height="54.86vw" /> };

/** 21:9 at night. */
export const UltrawideNight = { render: () => <Frame scheme="dark" height="54.86vw" /> };

/** 4:3: the left layers shrink until they meet the bamboo. */
export const Square = { render: () => <Frame scheme="light" width="133.33vh" /> };

/** 4:3 at night. */
export const SquareNight = { render: () => <Frame scheme="dark" width="133.33vh" /> };

/** Portrait: the left layers give way, the bamboo and Po stay. */
export const Portrait = { render: () => <Frame scheme="light" width="56.25vh" /> };

/** Portrait at night. */
export const PortraitNight = { render: () => <Frame scheme="dark" width="56.25vh" /> };
