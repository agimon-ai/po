import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createFileEditStorage } from '../../../services/fileEditStorage';
import { createFilesChannel } from '../../../services/filesChannel';

export default defineChannel(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const fileSystem = scope.resolve(PO_FS_CONTRACT);
    if (fileSystem === undefined) throw new Error('File-edit channel requires the po/fs file system.');
    return createFilesChannel(createFileEditStorage(yield* Path.Path, fileSystem, scope), invocation);
  }),
);
