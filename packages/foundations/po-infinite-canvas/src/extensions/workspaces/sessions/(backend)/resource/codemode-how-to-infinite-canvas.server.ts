import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** Code-mode guides are pinned: listed in the system prompt, outside the searchable skill catalog. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-infinite-canvas',
  description:
    'Build and edit *.canvas.json boards through the canvas namespace: page maps and video storyboards that connect artifacts, stories, frames and notes. Use when the person asks to map pages, plan a storyboard, or relate files visually.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-infinite-canvas/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-infinite-canvas/SKILL.md'),
}));
