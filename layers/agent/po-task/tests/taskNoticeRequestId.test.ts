import { describe, expect, it, vi } from 'vitest';

import { DelegationManager } from '../src/services/delegation';

describe('task notice admission key', () => {
  it('forwards a stable requestId to the notifier', async () => {
    const notify = vi.fn(async () => 'admitted' as const);
    const fake = { options: { notify } };
    const notifyModel = (
      DelegationManager.prototype as unknown as {
        notifyModel: (message: unknown, queued: boolean, requestId?: string) => Promise<string>;
      }
    ).notifyModel;
    const message = { customType: 't', content: 'c', display: true };
    await expect(notifyModel.call(fake, message, true, 'task-notice:2:req-1')).resolves.toBe('admitted');
    expect(notify).toHaveBeenCalledWith(message, {
      triggerTurn: true,
      deliverAs: 'steer',
      transcriptQueued: true,
      requestId: 'task-notice:2:req-1',
    });
  });
});
