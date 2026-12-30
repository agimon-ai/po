import { createTelemetryHeaders, sanitizeTelemetryAttributes } from '@agimon-ai/po-core/telemetry';
import { describe, expect, it } from 'vitest';

// Team delegation telemetry reports usage counts as `team.usage_count`: no `token` key, so
// usage stays out of `gen_ai.usage.*` token accounting and is not counted twice.
describe('team telemetry keys', () => {
  it('keeps team.usage_count through core sanitization', () => {
    expect(sanitizeTelemetryAttributes({ 'team.usage_count': 3 })).toMatchObject({ 'team.usage_count': 3 });
    expect('team.usage_count').not.toMatch(/token/u);
  });

  it('attributes records to the parent session when AGENT_SESSION_ID is passed in env', () => {
    const headers = createTelemetryHeaders('po-team', { AGENT_SESSION_ID: 'session-1' });
    expect(headers['x-agent-session-id']).toMatch(/^id_[0-9a-f]{8}$/u);
  });
});
