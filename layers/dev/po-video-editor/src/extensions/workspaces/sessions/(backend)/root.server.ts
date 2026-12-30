import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, defineService, type PoEffectRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { PO_VIDEO_EDITOR_CONTRACT } from '../../../../services/videoEditorService/contract';
import { buildVideoEditor } from './_lib/videoEditorRoot';

const videoEditorService = defineService(PO_VIDEO_EDITOR_CONTRACT, buildVideoEditor);

export default defineRoot(Effect.succeed(undefined), {
  id: '@agimon-ai/po-video-editor/session',
  exclusive: false,
  inject: [
    PoHeadlessHost,
    PO_FS_CONTRACT,
    PO_HOST_PROCESS_CONTRACT,
    PO_HOST_NETWORK_CONTRACT,
    PO_HOST_RUNTIME_CONTRACT,
  ],
  services: [videoEditorService],
}) as PoEffectRoot<
  undefined,
  never,
  never,
  '@agimon-ai/po-video-editor/session',
  readonly [
    typeof PoHeadlessHost,
    typeof PO_FS_CONTRACT,
    typeof PO_HOST_PROCESS_CONTRACT,
    typeof PO_HOST_NETWORK_CONTRACT,
    typeof PO_HOST_RUNTIME_CONTRACT,
  ],
  readonly [typeof videoEditorService],
  readonly [],
  readonly []
>;
