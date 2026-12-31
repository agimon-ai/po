import { createCloudflarePhotonImages } from '@agimon-ai/po-agent/images/cloudflare';
import { WorkerEntrypoint } from 'cloudflare:workers';

const images = createCloudflarePhotonImages();

/** Private service binding only. No public route or storage. */
export default class ImageWorker extends WorkerEntrypoint {
  // Cloudflare requires an event handler even for private RPC deployments.
  fetch(): Response {
    return new Response(null, { status: 404 });
  }

  prepare(...args: Parameters<typeof images.prepare>) {
    return images.prepare(...args);
  }
}
