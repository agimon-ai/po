import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

import { COMPUTER_USE_MODE_ID } from '../../../../../types/computerUseApi';

// Listed only while the Computer Use mode is selected, so it can say what is missing before a grant exists.
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-computer-use',
  description:
    'Observe and act on the application window, or the whole desktop, the person authorized through Po Desktop, using the computer namespace in exec. Use when Computer Use is on and the task needs the screen state, a semantic press, focus, set_value, scroll or native action, or an app launch.',
  kind: 'skill' as const,
  pinned: true,
  // Declared so the skill's links are known while Computer Use is off and its text is not read.
  relations: [],
  when: {
    state: { mode: COMPUTER_USE_MODE_ID },
    attribution: { kind: 'mode' as const, name: COMPUTER_USE_MODE_ID },
  },
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-computer-use/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-computer-use/SKILL.md'),
}));
