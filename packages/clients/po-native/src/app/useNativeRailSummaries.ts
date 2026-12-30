import { useHostRailSummaries } from '@agimon-ai/po-web-dashboard/core';

import { apiTransportForHost } from '../services/apiTransport';
const railRequest = (host?: string) => (host ? apiTransportForHost(host) : undefined);
export function useNativeRailSummaries() {
  useHostRailSummaries(railRequest);
}
