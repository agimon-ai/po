import { describe, expect, it, vi } from 'vitest';

import { subscribePromptDialogRequest } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/messagePromptDraft.native';
import saveMessage from '../../src/extensions/workspaces/sessions/(frontend)/action/save.message.native';

describe('native save-as-prompt message action', () => {
  it('keeps the web label and order without a web icon', () => {
    expect(saveMessage.label).toBe('Save as prompt');
    expect(saveMessage.order).toBe(40);
    expect(saveMessage.icon).toBeUndefined();
  });

  it('hands the message text to the prompt library as an unnamed draft', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePromptDialogRequest(listener);

    saveMessage.run({ sessionId: 'session-1', messageId: 'message-1', text: 'Review this change' });

    expect(listener).toHaveBeenCalledWith({ draft: { name: '', text: 'Review this change', original: '' } });
    unsubscribe();
  });
});
