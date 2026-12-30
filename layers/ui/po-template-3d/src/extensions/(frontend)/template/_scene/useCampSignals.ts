import { subscribeNetworkDeliveries } from '@agimon-ai/po-web-dashboard';
import { useEffect, useEffectEvent } from 'react';

export function useCampSignals(onSignal: (signal: { id: string; from: string; to: string }) => void): void {
  const deliver = useEffectEvent(onSignal);
  useEffect(() => subscribeNetworkDeliveries((signal) => deliver(signal)), []);
}
