import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
export function supportsProbe(namespace: unknown, key: unknown, purpose: unknown, destination: unknown) {
  return !(
    namespace !== 'secrets' ||
    typeof key !== 'string' ||
    !/^[A-Z][A-Z0-9_]{0,63}$/u.test(key) ||
    purpose !== 'verify' ||
    typeof destination !== 'string' ||
    !destination.startsWith('https://') ||
    !URL.canParse(destination) ||
    new URL(destination).origin !== destination
  );
}
function createEngine() {
  return Object.freeze({ supportsProbe });
}
export const WorkspaceEngine = defineServiceContract<ReturnType<typeof createEngine>>()('po/environment-engine', {
  scope: 'workspace',
  description: 'Validate environment probe parameters without accessing credentials.',
});
export const makeWorkspaceEngine = Effect.sync(createEngine);
