import { describe, expect, it } from 'vitest';

import { screenshotFile } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactFiles';

const uuid = '0f1e2d3c-4b5a-4968-8776-5a4b3c2d1e0f';

describe('screenshotFile', () => {
  it('reads a named screenshot as its sentence case name', () => {
    expect(screenshotFile('checkout-page.png')).toEqual({ kind: 'screenshot', label: 'Checkout page' });
    expect(screenshotFile('cart.jpeg')).toEqual({ kind: 'screenshot', label: 'Cart' });
  });

  it('reads an unnamed screenshot as Screenshot', () => {
    expect(screenshotFile(`screenshot-${uuid}.png`)).toEqual({ kind: 'screenshot', label: 'Screenshot' });
  });

  it('reads a saved tab snapshot with its site', () => {
    expect(screenshotFile('snapshot-20260101-000021-000-example-com.png')).toEqual({
      kind: 'screenshot',
      label: 'Snapshot · example-com',
    });
  });

  it('groups form review captures by their review', () => {
    expect(screenshotFile(`form-review-${uuid}-visible-area.jpeg`)).toEqual({
      kind: 'review',
      review: uuid,
      caption: 'Visible area',
    });
    expect(screenshotFile(`form-review-${uuid}-full-page.jpeg`)).toEqual({
      kind: 'review',
      review: uuid,
      caption: 'Full page',
    });
  });

  it('reads videos as recordings', () => {
    expect(screenshotFile(`recording-${uuid}.webm`)).toEqual({ kind: 'recording' });
  });
});
