import type { Mode } from '@agimon-ai/po-web-dashboard';
import { describe, expect, it } from 'vitest';

import { offModes, revealedTab } from '../../src/extensions/(frontend)/template/_lib/modeReveal';

const mode = (name: string, availability: Mode['availability'], id = name): Mode => ({
  name,
  id,
  keys: '',
  availability,
  detail: '',
  unavailableReason: '',
});
const faces = [{ id: 'help' }, { id: 'review', requiredMode: 'review' }, { id: 'artifacts' }];
const groups = [{ name: 'plan' }, { name: 'computer-use' }];

describe('revealing a mode that turned on', () => {
  it('opens a gated mode tab or Activity where its group lives, but not Help', () => {
    const before = offModes([
      mode('help', 'off'),
      mode('review', 'off'),
      mode('plan', 'off'),
      mode('computer use', 'off', 'computer-use'),
    ]);
    expect(revealedTab(before, [mode('help', 'on')], faces, groups)).toBeNull();
    expect(revealedTab(before, [mode('review', 'on')], faces, groups)).toBe('review');
    expect(revealedTab(before, [mode('plan', 'on')], faces, groups)).toBe('activity');
    expect(revealedTab(before, [mode('computer use', 'on', 'computer-use')], faces, groups)).toBe('activity');
  });

  it('stays quiet for modes already on, still arriving, or with nothing to show', () => {
    expect(revealedTab(offModes([mode('help', 'on')]), [mode('help', 'on')], faces, groups)).toBeNull();
    expect(revealedTab(offModes([mode('help', 'unavailable')]), [mode('help', 'on')], faces, groups)).toBeNull();
    expect(revealedTab(offModes([mode('goal', 'off')]), [mode('goal', 'on')], faces, groups)).toBeNull();
  });
});
