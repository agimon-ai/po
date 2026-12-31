import type { createCloudflarePhotonImages as localProcessor } from '@agimon-ai/po-agent/images/cloudflare';
import { env } from 'cloudflare:workers';

import type ImageWorker from '../bin/images';

export const createCloudflarePhotonImages: typeof localProcessor = () => ({
  async prepare(bytes, mime, limits) {
    const { PO_IMAGES } = env as { PO_IMAGES: Service<ImageWorker> };
    return PO_IMAGES.prepare(bytes, mime, limits);
  },
});
