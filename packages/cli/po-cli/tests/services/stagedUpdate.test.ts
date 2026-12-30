import { describe, expect, it, vi } from 'vitest';

import { createStagedUpdate } from '../../src/builders/server/stagedUpdate';

function fixture() {
  const pointer = { signature: 'one' as string | undefined };
  const reload = vi.fn(async () => {});
  const onChange = vi.fn();
  const update = createStagedUpdate({ readSignature: async () => pointer.signature, reload, onChange });
  return { pointer, reload, onChange, update };
}

describe('staged update', () => {
  it('is available only when a sync changed what the host serves, and announces it once', async () => {
    const { pointer, onChange, update } = fixture();
    await update.markApplied();
    await update.check();
    expect(update.available).toBe(false);
    expect(onChange).not.toHaveBeenCalled();

    pointer.signature = 'two';
    await update.check();
    await update.check();
    expect(update.available).toBe(true);
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('shares one reload between concurrent applies and then clears', async () => {
    const { pointer, reload, update } = fixture();
    await update.markApplied();
    pointer.signature = 'two';
    await update.check();
    await Promise.all([update.apply(), update.apply()]);
    expect(reload).toHaveBeenCalledOnce();
    expect(update.available).toBe(false);
  });

  it('stays available when the reload fails or a newer sync lands during it', async () => {
    const { pointer, reload, update } = fixture();
    await update.markApplied();
    pointer.signature = 'two';
    await update.check();
    reload.mockRejectedValueOnce(new Error('reload failed'));
    await expect(update.apply()).rejects.toThrow('reload failed');
    expect(update.available).toBe(true);

    reload.mockImplementationOnce(async () => {
      pointer.signature = 'three';
    });
    await update.apply();
    expect(update.available).toBe(true);
  });
});
