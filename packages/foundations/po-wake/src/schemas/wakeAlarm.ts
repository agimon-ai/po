import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const PO_WAKE_ALARM_SERVICE = 'po/wake-alarm';

export interface PoWakeAlarm {
  /** When true (e.g. single-session Durable Object alarms), drain() awaits dispatched deliveries instead of detaching them. */
  readonly awaitDeliveries?: boolean;
  arm(at: number | undefined): Promise<void>;
  onAlarm(handler: () => Promise<void>): () => void;
}

/** Host contract an edge runtime binds when it owns the durable alarm; Node arms an in-process timer instead. */
export const PO_WAKE_ALARM_CONTRACT = defineServiceContract<PoWakeAlarm>()('po/wake-alarm', {
  scope: 'host',
  description: 'Arm the single durable alarm that drains due assistant wake deadlines.',
});
