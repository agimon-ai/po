import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_TRAIL_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Path } from 'effect';

import { PACKAGE_SOURCE } from '../../../../constants/package';
import { createHeadlessEditTool, editErrorResult, editOutputOptions, editProgram } from '../../../../services/editTool';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export default defineRoot(
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const filesystem = yield* PO_FS_CONTRACT;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
    const editHost = { paths, hostCrypto, hostRuntime };
    const invocation = yield* PoInvocation;
    const onCommitted = async (report: { path: string; toolCallId?: string; revisionRef?: string }) => {
      const audit = scope.resolve(PO_AUDIT_TRAIL_CONTRACT);
      if (!audit) return;
      await audit.recordCommitted({
        resource: { kind: 'file', path: report.path },
        action: 'update',
        producer: 'po-edit',
        ...(report.toolCallId ? { mutationKey: report.toolCallId } : {}),
        ...(report.revisionRef ? { revisionRef: report.revisionRef } : {}),
      });
    };
    const tool = createHeadlessEditTool(() => filesystem, editHost, onCommitted);
    const direct: typeof tool = {
      ...tool,
      async execute(toolCallId, params, signal, _update, context) {
        let outcome!: Awaited<ReturnType<typeof tool.execute>>;
        let pending: ReturnType<typeof tool.execute> | undefined;
        const exit = await invocation.runExit(
          editProgram(
            params,
            context.cwd,
            filesystem,
            editHost,
            invocation,
            signal,
            (transaction) => {
              pending = transaction;
            },
            { toolCallId, onCommitted, output: editOutputOptions(context) },
          ).pipe(
            Effect.catch((error) => Effect.succeed(editErrorResult(error))),
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_edit.edit'),
          ),
        );
        if (Exit.isFailure(exit)) {
          // An admitted write may already have committed. Observe its settlement without retrying.
          if (pending) return pending.catch(editErrorResult);
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
          throw new Error('Operation failed.', { cause: exit.cause });
        }
        return outcome;
      },
    };
    const stop = scope.follow(PO_CODEMODE_FILES_CONTRACT, (files) => {
      const registration = files.register(
        PACKAGE_SOURCE,
        direct,
        'For files.edit({ path, hash, edits: [{ from, to, content? }] }), copy the latest @file hash and inclusive hashline anchors (5#abc) from one snapshot. Re-read on conflict.',
      );
      return () => registration.dispose();
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return direct;
  }),
  { id: '@agimon-ai/po-edit/session', exclusive: false, inject: [PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT] },
);
