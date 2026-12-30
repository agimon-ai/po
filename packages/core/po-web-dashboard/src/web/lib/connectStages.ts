/** Host readiness and focused-session work are separate: a live directory does not imply a bound session. */
export const connectStages = {
  local: { host: ['hub', 'summaries'], home: 'supported', session: ['attach', 'protocol-bind'] },
  paired: {
    host: ['route', 'authenticate', 'preface', 'hub', 'summaries'],
    home: 'supported',
    session: ['attach', 'protocol-bind'],
  },
  cloud: { host: ['directory'], home: 'skipped', session: ['protocol-bind'] },
} as const;

/** Never infer revoked session access from a feature probe or a different authority's response. */
export function connectRefusal(
  operation: 'paired/client-devices' | 'paired/hub' | 'cloud/session',
  status: number,
): 'compatible' | 'reauthenticate' | 'denied' | undefined {
  if (status === 401) return 'reauthenticate';
  if (operation === 'paired/client-devices' && status === 403) return 'compatible';
  if (status === 403 || (operation === 'cloud/session' && status === 404)) return 'denied';
  return undefined;
}
