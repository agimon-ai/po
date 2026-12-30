import type { PluginEntry } from '../../../../types/plugins';
import { matchesShowcase } from '../../../lib/catalogEntries';
import { pluginShowcase } from '../showcase';

export const heroArtwork = new URL('./po-feature.webp', import.meta.url).href;

const artwork = {
  'image-gen': new URL('./image-gen.webp', import.meta.url).href,
  spreadsheet: new URL('./spreadsheet.webp', import.meta.url).href,
  team: new URL('./team.webp', import.meta.url).href,
  browser: new URL('./browser.webp', import.meta.url).href,
  ios: new URL('./ios.webp', import.meta.url).href,
  'video-editor': new URL('./video-editor.webp', import.meta.url).href,
  'source-control': new URL('./source-control.webp', import.meta.url).href,
  calendar: new URL('./calendar.webp', import.meta.url).href,
  template: new URL('./template.webp', import.meta.url).href,
  lang: new URL('./lang.webp', import.meta.url).href,
  llm: new URL('./llm.webp', import.meta.url).href,
  identity: new URL('./identity.webp', import.meta.url).href,
  sandbox: new URL('./sandbox.webp', import.meta.url).href,
  design: new URL('./design.webp', import.meta.url).href,
  task: new URL('./task.webp', import.meta.url).href,
  'ask-user': new URL('./ask-user.webp', import.meta.url).href,
  coding: new URL('./coding.webp', import.meta.url).href,
  'web-search': new URL('./web-search.webp', import.meta.url).href,
  workflow: new URL('./workflow.webp', import.meta.url).href,
  'template-3d': new URL('./template-3d.webp', import.meta.url).href,
  'model-guidance': new URL('./model-guidance.webp', import.meta.url).href,
} satisfies Record<keyof typeof pluginShowcase, string>;

export function pluginArtwork(plugin: PluginEntry): string | undefined {
  const sample = Object.values(pluginShowcase).find((item) => matchesShowcase(plugin, item));
  return sample && artwork[sample.id];
}
