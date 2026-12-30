import { defineRoute } from '@agimon-ai/po-core/pluginAbi';

const route: ReturnType<typeof defineRoute<never, never>> = defineRoute({
  basePath: 'sample-status',
  start: () => ({ close: () => undefined, fetch: () => Response.json({ status: 'sample-worker-ready' }) }),
});
export default route;
