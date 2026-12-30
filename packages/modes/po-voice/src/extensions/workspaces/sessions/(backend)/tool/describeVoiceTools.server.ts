import { defineServerTool, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';
import type { TSchema } from 'typebox';

import { voiceTool } from '../_lib/surfaces';
import root from '../root.server';

export default defineServerTool<TSchema, never, PoRootIdentity<'@agimon-ai/po-voice/session'>>(
  Effect.map(root.tag, (voice) => voiceTool(voice, 'describe_voice_tools')),
);
