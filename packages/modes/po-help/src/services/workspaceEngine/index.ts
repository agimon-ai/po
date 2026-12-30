import {
  defineServiceContract,
  HOST_SLOT_METADATA,
  type BrainFill,
  type BrainSlot,
  type BrainSlotsSnapshot,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { BrainIndex } from './type';

export const WorkspaceEngine = defineServiceContract<BrainIndex>()('po/po-help/engine', {
  scope: 'workspace',
  description: 'Index Brain slot metadata against admitted mounts.',
});

export function createBrainIndex(): BrainIndex {
  // Only built-in declarations outlive a read. Even the host scope identity comes from the caller.
  const hostSlots = new Map<string, Omit<BrainSlot, 'scope'>>();
  for (const declaration of Object.values(HOST_SLOT_METADATA)) {
    hostSlots.set(`host\0${declaration.slot}`, {
      id: `host:${declaration.slot}`,
      name: declaration.slot,

      owner: { kind: 'host', packageName: null, origin: 'unknown' },
      description: declaration.description,
      parent: 'parent' in declaration ? declaration.parent : null,
      kind: declaration.kind,
    });
  }
  return {
    slots(snapshot) {
      const diagnostics = [...snapshot.diagnostics];
      const packages = snapshot.clientPackages ?? snapshot.packages;
      if (snapshot.clientPackages === undefined)
        diagnostics.push(
          'Coverage gap: browser mount inventory unavailable; only matching server installations are described.',
        );
      const slots = new Map<string, BrainSlot>();
      const fills = new Map<string, BrainFill>();
      const globalScope = snapshot.scopes.find((scope) => scope.level === 'host');
      if (globalScope) for (const [key, slot] of hostSlots) slots.set(key, { ...slot, scope: globalScope });
      // Apply outer mounts first. A manifest describes possible mounts, not admission.
      // Only descriptors matching an actual installation at this scope are evidence.
      for (const scope of [...snapshot.scopes].reverse()) {
        for (const pkg of packages) {
          if (pkg.scope.id !== scope.id) continue;
          const name = pkg.owner.packageName ?? `${pkg.owner.kind}:${pkg.scope.id}`;
          if (pkg.web === null) {
            diagnostics.push(`${name}: web metadata unavailable.`);
            continue;
          }
          diagnostics.push(...pkg.web.diagnostics.map((message) => `${name}: ${message}`));
          for (const declaration of pkg.web.slots) {
            if (declaration.scope !== scope.level) continue;
            slots.set(`${name}\0${declaration.name}`, {
              id: `${name}:${declaration.name}`,
              name: declaration.name,
              scope,
              owner: pkg.owner,
              description: declaration.description ?? null,
              parent: declaration.parent ?? null,
              kind: declaration.kind,
            });
          }
          for (const declaration of pkg.web.fills) {
            if (declaration.scope !== scope.level) continue;
            fills.set(`${name}\0${declaration.slot}\0${declaration.id}`, {
              ...declaration,
              scope,
              owner: pkg.owner,
            });
          }
        }
      }
      const values = [...slots.values()];
      // Index only this snapshot. Preserve first-match fallback across owners.
      const byName = new Map<string, BrainSlot>();
      const byOwner = new Map<string | null, Map<string, BrainSlot>>();
      for (const slot of values) {
        if (!byName.has(slot.name)) byName.set(slot.name, slot);
        const owner = slot.owner.packageName;
        const owned = byOwner.get(owner) ?? new Map<string, BrainSlot>();
        if (!owned.has(slot.name)) owned.set(slot.name, slot);
        byOwner.set(owner, owned);
      }
      for (const slot of values) {
        const visited = new Set<string>([slot.name]);
        let parent = slot.parent;
        while (parent !== null) {
          if (visited.has(parent)) {
            diagnostics.push(`Slot ${slot.name}: parent cycle at ${parent}.`);
            break;
          }
          visited.add(parent);
          const next = byOwner.get(slot.owner.packageName)?.get(parent) ?? byName.get(parent);
          if (!next) {
            diagnostics.push(`Slot ${slot.name}: missing parent ${parent}.`);
            break;
          }
          parent = next.parent;
        }
      }
      const result: BrainSlotsSnapshot = {
        scope: snapshot.scope,
        scopes: snapshot.scopes,
        slots: values,
        fills: [...fills.values()],
        diagnostics: [...new Set(diagnostics)],
      };
      return structuredClone(result);
    },
  };
}

export const makeWorkspaceEngine = Effect.sync(createBrainIndex);
