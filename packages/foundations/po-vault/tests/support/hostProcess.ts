import { HostProcess } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';

export function nodeProcess() {
  return Effect.runSync(Effect.provide(HostProcess, createNodePlatformBaseLayer()));
}
