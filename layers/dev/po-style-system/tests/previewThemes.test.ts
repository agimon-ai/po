import { BUILTIN_THEMES } from '@agimon-ai/po-theme';

import { PREVIEW_THEMES } from '../src/constants/previewThemes';

it('offers exactly the shipped Po themes', () => {
  expect(PREVIEW_THEMES.map(({ name, label }) => ({ name, label }))).toEqual(
    BUILTIN_THEMES.map(({ name, label }) => ({ name, label })),
  );
});
