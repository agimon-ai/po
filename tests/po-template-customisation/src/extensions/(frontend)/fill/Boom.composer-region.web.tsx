import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

/** Set this key to make the fill throw, proving the composer survives a broken override. */
const BOOM_KEY = 'po.test.boom';

function Boom({ children }: WebPluginSlotProps) {
  if (window.localStorage.getItem(BOOM_KEY) !== null) throw new Error('A deliberately broken composer override.');
  return children;
}

export default defineFill({ component: Boom });
