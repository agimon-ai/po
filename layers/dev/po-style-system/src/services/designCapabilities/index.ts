import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export interface DesignCapabilities {
  readonly operations: readonly string[];
  readonly fidelity: 'BLOCKED';
}

export const DESIGN_CAPABILITIES_CONTRACT = defineServiceContract<DesignCapabilities>()('po/design-capabilities', {
  scope: 'session',
  description: 'Available design operations. Static evidence cannot establish rendered fidelity.',
});

export const portableCapabilities: DesignCapabilities = Object.freeze({
  operations: Object.freeze(['discover', 'metadata', 'check', 'verify']),
  fidelity: 'BLOCKED',
});

export function unavailable(operation: string): never {
  throw Object.assign(new Error('capability_unavailable: design.' + operation), {
    code: 'capability_unavailable',
    operation,
  });
}
