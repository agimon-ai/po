// Edge provider image fixture: po-core's fitter inside workerd, built by the real edge pipeline
// (tests/providerImagesWorkerd.test.ts). The source path lets edge resolution pick index.edge.ts.
import type { Message } from '@earendil-works/pi-ai';

import { createProviderImageFitter } from '../../../../../core/po-core/src/services/providerImages';

const fit = createProviderImageFitter();

export const worker = {
  async fetch(request: Request): Promise<Response> {
    const image = (await request.json()) as { data: string; mimeType: string };
    const [message] = await fit([{ role: 'user', content: [{ type: 'image', ...image }], timestamp: 1 }]);
    const [part] = (message as Extract<Message, { role: 'user' }>).content;
    return Response.json(part);
  },
};

export default worker;
