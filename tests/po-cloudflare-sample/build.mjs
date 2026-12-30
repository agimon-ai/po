import { buildCloudflare } from '@agimon-ai/po-cloudflare-kit/build';

await buildCloudflare({
  root: import.meta.dirname,
  stage: 'sample',
  config: { name: 'po-sample', durable_objects: { bindings: [] } },
  entries: { objects: 'objects.ts', gateway: 'gateway.ts', spreadsheets: 'spreadsheets.ts' },
  plugins: ['./plugin'],
});
