import materialGlyphs from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialIcons.json';
import { describe, expect, it } from 'vitest';

import { ICON_GLYPHS } from '../src/icons/iconGlyphs';

const WEB_ICON_NAMES = [
  'Check',
  'Languages',
  'ChevronDown',
  'ChevronRight',
  'ChevronLeft',
  'ChevronUp',
  'Alert',
  'Copy',
  'Message',
  'Help',
  'Kebab',
  'Menu',
  'Edit',
  'Gear',
  'Send',
  'List',
  'Target',
  'Task',
  'Trash',
  'Wrench',
  'Close',
  'File',
  'Search',
  'Image',
  'Sliders',
  'Folder',
  'Globe',
  'Branch',
  'Fork',
  'Home',
  'Activity',
  'ArrowRight',
  'Plus',
  'User',
  'Users',
  'IdCard',
  'PlayCircle',
  'Workflow',
  'Palette',
  'Lightbulb',
  'Sparkles',
  'Lock',
  'Shield',
  'Download',
  'Mic',
  'Monitor',
  'Server',
  'Smartphone',
  'Stop',
  'AudioLines',
  'Terminal',
  'Hand',
  'Pointer',
  'Note',
  'Pin',
  'Box',
  'Undo',
  'Redo',
  'ArrowUpRight',
  'Highlighter',
  'Eraser',
  'Minus',
  'Fit',
  'Refresh',
  'Calendar',
  'Play',
  'Pause',
  'Back10',
  'Forward10',
  'StepBack',
  'StepForward',
];
const SF_SYMBOL_NAME = /^[a-z0-9]+(\.[a-z0-9]+)*$/;

describe('native icon set', () => {
  it('covers exactly the shared icon names', () => {
    expect(Object.keys(ICON_GLYPHS).sort()).toEqual([...WEB_ICON_NAMES].sort());
  });

  it.each(Object.entries(ICON_GLYPHS))('%s has an SF Symbol name and an existing Material glyph', (_name, glyph) => {
    expect(glyph.sf).toMatch(SF_SYMBOL_NAME);
    expect(materialGlyphs).toHaveProperty([glyph.material]);
    expect(typeof (materialGlyphs as Record<string, number>)[glyph.material]).toBe('number');
  });
});
