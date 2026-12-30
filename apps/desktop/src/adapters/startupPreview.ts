import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { inkLayout } from '@agimon-ai/po-backdrop-bamboo/inkGeometry';

import { renderStartupHtml, type StartupScreen } from '../services/startupPage';

const require = createRequire(import.meta.url);

async function embedded(target: string | URL, mime: string): Promise<string> {
  return `data:${mime};base64,${(await readFile(target)).toString('base64')}`;
}

/** One startup screen, drawn from the same bundled files Desktop uses. */
export async function startupPreview(screen: StartupScreen): Promise<string> {
  const [themeText, iconUrl, grain, topLeft, bottomLeft, right] = await Promise.all([
    readFile(new URL('../../resources/po-one-light.json', import.meta.url), 'utf8'),
    embedded(new URL('../../resources/icon-512.png', import.meta.url), 'image/png'),
    embedded(require.resolve('@agimon-ai/po-backdrop-bamboo/assets/day-grain.webp'), 'image/webp'),
    embedded(require.resolve('@agimon-ai/po-backdrop-bamboo/assets/day-top-left.webp'), 'image/webp'),
    embedded(require.resolve('@agimon-ai/po-backdrop-bamboo/assets/day-bottom-left.webp'), 'image/webp'),
    embedded(require.resolve('@agimon-ai/po-backdrop-bamboo/assets/day-right.webp'), 'image/webp'),
  ]);
  const theme = JSON.parse(themeText) as { tokens?: unknown };
  return renderStartupHtml(
    {
      iconUrl,
      backdrop: { grain, topLeft, bottomLeft, right },
      layout: inkLayout(),
      colors: theme.tokens,
    },
    screen,
  );
}
