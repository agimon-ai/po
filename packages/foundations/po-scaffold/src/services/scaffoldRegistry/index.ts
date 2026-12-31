import { Schema } from 'effect';

import { scaffoldSetId } from '../../schemas/scaffoldInputs';
import type { PoScaffoldRegistry, RegisteredScaffoldSet } from './type';

/**
 * The host's registry of package-contributed template sets, in registration order. One owner's
 * registrations of a set stack, because an atomic reload registers the replacement before the retiring
 * generation withdraws; another owner's set id is still refused.
 */
export function createScaffoldRegistry(): PoScaffoldRegistry {
  const sets = new Map<string, RegisteredScaffoldSet>();
  const stacks = new Map<string, RegisteredScaffoldSet[]>();
  let gen = 0;
  return {
    register(source, owner) {
      Schema.decodeUnknownSync(scaffoldSetId)(source.id);
      const existing = sets.get(source.id);
      if (existing && existing.owner !== owner) {
        throw new Error(`Template set "${source.id}" is already registered by ${existing.owner}.`);
      }
      const entry = { source, owner };
      const stack = stacks.get(source.id) ?? [];
      stack.push(entry);
      stacks.set(source.id, stack);
      sets.set(source.id, entry);
      gen += 1;
      return {
        dispose: () => {
          const index = stack.indexOf(entry);
          if (index < 0 || stacks.get(source.id) !== stack) return;
          stack.splice(index, 1);
          const visible = stack.at(-1);
          if (sets.get(source.id) === visible) return;
          if (visible) sets.set(source.id, visible);
          else {
            sets.delete(source.id);
            stacks.delete(source.id);
          }
          gen += 1;
        },
      };
    },
    list: () => [...sets.values()],
    generation: () => gen,
  };
}
