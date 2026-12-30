import { sha256 } from '../sandboxDigest';

const IMAGE_REPOSITORY = 'po-sandbox';
const DIGEST_LENGTH = 16;

/** The Dockerfile includes the CLI pin, so either a definition change or a version change misses the cache. */
export async function sandboxImageTag(dockerfile: string): Promise<string> {
  return `${IMAGE_REPOSITORY}:${(await sha256(dockerfile)).slice(0, DIGEST_LENGTH)}`;
}
