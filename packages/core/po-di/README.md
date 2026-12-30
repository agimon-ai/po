# Po DI

`@agimon-ai/po-di` provides portable Effect primitives for dependency graphs, resource lifetimes and readiness. Use it when implementing a host. Extension authors normally use `@agimon-ai/po-core/pluginAbi` and `@agimon-ai/po-core/serverPlugin` instead. See the [plugin lifecycle guide](https://github.com/agimon-ai/po/blob/main/packages/core/po-core/docs/plugins.md).

## Choose the owner

| Entry point     | Responsibility                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------- |
| `./graph`       | Plan dependency order, resolve scoped bindings and fence service proxies.                         |
| `./lifecycle`   | Build and retire layers, share resources, supervise generations and admit requests.               |
| `./readiness`   | Read or await a readiness cell and distinguish an unsatisfied dependency from a terminal failure. |
| `./transaction` | Prepare participant changes and publish bindings, readiness and associated metadata together.     |
| `./reactive`    | Publish immutable data updates within a generation or replace the generation.                     |

The host supplies scope identities, trust decisions and build identities. DI does not discover packages, approve code or commit filesystem changes. Keep the host and its participants on the same runtime instance. A package name or a copied cell descriptor cannot establish ownership.

## Publish a replacement

Suppose a service is serving generation A while the host builds B. A reader must not see B's graph with A's bindings. The host uses one `DiTransactionCoordinator` and its `DiPublicationOwner` for the change.

1. **Prepare outside the transaction.** Build B, validate its dependencies and stage readiness with `publication.stage(gate, providers, metadata)`. Give admitted participants the coordinator's cell factory, not the coordinator. Staging alone does not make B ready.
2. **Record what the decision depends on.** Call `begin()`, `observe` any additional cells read by the decision, and `stage` trusted participants. `prepareCommit()` collects the proposed swaps and rejects duplicate targets.
3. **Commit once.** Pass the staged readiness `publish` Effect to `commit`. In one `Effect.tx`, the owner checks each expected value by identity and revision, applies the writes, publishes readiness and advances its revision. The revision catches a value that changed away and back. Keep I/O, callbacks and resource acquisition outside this step.
4. **Settle the correct side.** A stale fence returns `false`. Abort the unsuccessful transaction, dispose provisional resources and prepare again from fresh state if appropriate. On success, run `postCommit()` and inspect its settled results. A failed notification does not undo a committed publication.

A readiness lease validates the exact cells for the node and its provider closure. A late withdrawal from A cannot clear B, even when a numeric generation ID is reused. `DiSharedPool` tracks structural borrowers separately from active leases. Reusing a resource requires compatible ownership and inputs, not just a matching package name.

## Code changes and state changes

`DiReactiveCell` exposes a snapshot with `generation`, `dataRevision` and `value`. Use `replace` for a newer generation and `commit` for new data owned by the current generation. A replacement resets the data revision. Supply the revision observed before asynchronous work so a late result cannot overwrite newer data.

```ts
import { DiReactiveCell } from '@agimon-ai/po-di/reactive';

const selection = new DiReactiveCell(1, { enabled: false });
const before = selection.read();
selection.commit(before.generation, { enabled: true }, before.dataRevision);
selection.replace(1, 2, { enabled: false });
// A delayed result for generation 1 cannot modify generation 2.
selection.commit(before.generation, { enabled: true }, before.dataRevision); // false
```

Use plain, cloneable data. A reactive cell is not a multi-cell transaction or an authorization token. For a change that must move several bindings together, use the transaction coordinator.

## Verify

Run `pnpm test` from this package. Start with [publication ownership](https://github.com/agimon-ai/po/blob/main/packages/core/po-di/tests/unit/services/diPublicationOwner.test.ts), [transaction failures](https://github.com/agimon-ai/po/blob/main/packages/core/po-di/tests/fault/transaction.test.ts), [generation leases](https://github.com/agimon-ai/po/blob/main/packages/core/po-di/tests/fault/generationGate.test.ts) and [reactive revisions](https://github.com/agimon-ai/po/blob/main/packages/core/po-di/tests/unit/reactive.test.ts).
