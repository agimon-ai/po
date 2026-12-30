import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import iosSessionRoot from '../root.server';
import createIosActivityChannel from './_lib/ios-activity.server';
export default defineChannel(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const { polls } = yield* iosSessionRoot.tag;
    return createIosActivityChannel(invocation, polls);
  }),
);
