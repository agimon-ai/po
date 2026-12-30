import { describe, expect, it } from 'vitest';

import {
  askUserPromptBody,
  DEFAULT_NOTIFICATION_ALERTS,
  decideNotificationDelivery,
  resolveNotificationAlerts,
  supportsShellTitle,
  warrantsAttentionNotification,
  warrantsSettledNotification,
} from '../../src/services/notificationPolicy';

describe('warrantsAttentionNotification', () => {
  it('announces a dialog the agent opened mid-run', () => {
    expect(warrantsAttentionNotification({ agentRunning: true, askUserBlocked: false })).toBe(true);
  });

  it('stays quiet for a dialog the user opened themselves', () => {
    expect(warrantsAttentionNotification({ agentRunning: false, askUserBlocked: false })).toBe(false);
  });

  it('stays quiet while an ask-user prompt already announced itself', () => {
    expect(warrantsAttentionNotification({ agentRunning: true, askUserBlocked: true })).toBe(false);
  });
});

describe('warrantsSettledNotification', () => {
  it('reports a run that has actually stopped', () => {
    expect(warrantsSettledNotification(false)).toBe(true);
  });

  it('stays quiet while a follow-up message is queued', () => {
    expect(warrantsSettledNotification(true)).toBe(false);
  });
});

describe('supportsShellTitle', () => {
  it('writes titles to an attached terminal', () => {
    expect(supportsShellTitle({ hasUI: true, mode: 'tui' })).toBe(true);
  });

  it('keeps escape sequences out of RPC output', () => {
    expect(supportsShellTitle({ hasUI: true, mode: 'rpc' })).toBe(false);
  });

  it('writes nothing when the session has no UI', () => {
    expect(supportsShellTitle({ hasUI: false })).toBe(false);
  });
});

describe('askUserPromptBody', () => {
  it('uses the question the prompt is blocking on', () => {
    expect(askUserPromptBody([{ question: 'Which implementation?' }, { question: 'Ignored' }])).toBe(
      'Which implementation?',
    );
  });

  it('falls back to a generic body when the prompt asked nothing', () => {
    expect(askUserPromptBody([])).toBe('The agent is waiting for your feedback.');
  });
});

describe('decideNotificationDelivery', () => {
  it('defaults approvals and input on, and finished off', () => {
    expect(DEFAULT_NOTIFICATION_ALERTS).toEqual({ approvals: true, input: true, finished: false });
    expect(resolveNotificationAlerts()).toEqual({ approvals: true, input: true, finished: false });
    expect(resolveNotificationAlerts({ finished: true, approvals: false })).toEqual({
      approvals: false,
      input: true,
      finished: true,
    });
  });

  it('suppresses none, disabled categories, and visible targets', () => {
    expect(
      decideNotificationDelivery({ category: 'none', targetVisible: false, appActive: false, preferInApp: true }),
    ).toBe('suppress');
    expect(
      decideNotificationDelivery({ category: 'finished', targetVisible: false, appActive: false, preferInApp: true }),
    ).toBe('suppress');
    expect(
      decideNotificationDelivery({
        category: 'approvals',
        alerts: { approvals: false },
        targetVisible: false,
        appActive: false,
        preferInApp: true,
      }),
    ).toBe('suppress');
    expect(
      decideNotificationDelivery({ category: 'approvals', targetVisible: true, appActive: true, preferInApp: true }),
    ).toBe('suppress');
  });

  it('prefers in-app when active and enabled, otherwise external', () => {
    expect(
      decideNotificationDelivery({ category: 'approvals', targetVisible: false, appActive: true, preferInApp: true }),
    ).toBe('in-app');
    expect(
      decideNotificationDelivery({ category: 'approvals', targetVisible: false, appActive: true, preferInApp: false }),
    ).toBe('external');
    expect(
      decideNotificationDelivery({ category: 'input', targetVisible: false, appActive: false, preferInApp: true }),
    ).toBe('external');
    expect(
      decideNotificationDelivery({
        category: 'finished',
        alerts: { finished: true },
        targetVisible: false,
        appActive: false,
        preferInApp: true,
      }),
    ).toBe('external');
  });
});
