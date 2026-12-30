import { describe, expect, it } from 'vitest';

import { createCanvasNamespace } from '../../src/services/canvasNamespace';

describe('namespace access declaration', () => {
  it('declares its caller contract', () => {
    const namespace = createCanvasNamespace({ sessionId: 's' } as never);
    expect(namespace.access).toMatchObject({ caller: 'any', childScope: 'honors-run-child', effect: 'read' });
    expect(namespace.access?.members?.addNodes).toEqual({
      effect: 'write',
      outputs: [{ key: 'path', format: 'temporary-canvas' }],
    });
    expect(namespace.access?.members?.exportImage?.outputs).toEqual([
      { key: 'outputPath', optional: true, format: 'temporary-canvas-png' },
    ]);
    expect(namespace.access?.members?.reply).toEqual({
      caller: 'main',
      effect: 'write',
      outputs: [{ key: 'path', format: 'temporary-canvas' }],
    });
    expect(namespace.access?.members?.read).toBeUndefined();
  });
});
