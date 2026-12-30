import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Context, Effect, Layer, Option } from 'effect';

import { McpSessionMountError } from '../../../../../dataTypes/sessionMountErrors';
import { WorkspaceEngine } from '../../../../../services/workspaceEngine';

const makeCapabilities = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const agent = Option.getOrUndefined(yield* Effect.serviceOption(PoHeadlessHost));
  const invocation = yield* PoInvocation;
  return { host, scope, agent, invocation, engine: yield* WorkspaceEngine };
});
const Capabilities = Context.Service<Effect.Success<typeof makeCapabilities>>('po-mcp/session-capabilities');
const layer = Layer.effect(Capabilities, makeCapabilities);

type Inputs = Effect.Success<typeof makeCapabilities>;
export type McpInvocation = Inputs['invocation'];

export const mountSession = <A>(
  create: (inputs: Inputs & { signal: AbortSignal }) => {
    value: A;
    mount: (scope: Inputs['scope']) => Promise<() => Promise<void>>;
    onDispose: () => Promise<void>;
  },
) =>
  Effect.gen(function* () {
    const inputs = Context.get(yield* Layer.build(layer), Capabilities);
    const owner = new AbortController();
    const root = create({ ...inputs, signal: owner.signal });
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        owner.abort();
        return root.onDispose();
      }),
    );
    // Mount and teardown cannot use invocation: it is live only between those boundaries.
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => root.mount(inputs.scope),
        catch: (cause) => new McpSessionMountError({ cause }),
      }).pipe(Effect.orDie),
      (release) =>
        Effect.promise(() => {
          owner.abort();
          return release();
        }),
    );
    return root.value;
  });
