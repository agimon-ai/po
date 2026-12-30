import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const PATH = 'src/prompts/codemode-how-to-video-editor/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-video-editor',
  description:
    'Open HyperFrames compositions in Studio, read their timed shots and Studio selection, lint them, render them to MP4, capture preview stills and stage the optional workspace theme.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, PATH),
  read: () => resources.read(import.meta.url, PATH),
}));
