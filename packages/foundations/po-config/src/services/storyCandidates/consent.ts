import { BACKGROUND_CONTEXT, readTextIfExists, writeFileAtomic, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

import type { HostConfigService } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';
import type { StoryReviewConsent } from './type';

const hash = Type.String({ pattern: '^[a-f0-9]{64}$' });
const model = Type.String({ minLength: 1, maxLength: 256 });
const consentSchema = Type.Object(
  {
    consentRevision: hash,
    configSha256: hash,
    confirmedAt: Type.Integer({ minimum: 1 }),
    confirmedBy: Type.String({ minLength: 1 }),
    trigger: Type.Union([Type.Literal('artifact'), Type.Literal('on-demand')]),
    authorizedPrimary: model,
    authorizedFallbacks: Type.Array(model, { maxItems: 2, uniqueItems: true }),
    automaticResolvedPrimary: Type.Optional(model),
  },
  { additionalProperties: false },
);

const consentPath = (path: ConfigPath, config: string) => path.join(path.dirname(config), '.po-review-consent.json');

export async function readStoryConsent(
  fs: FileSystem,
  host: HostConfigService,
  path: ConfigPath,
): Promise<StoryReviewConsent | undefined> {
  try {
    const raw = await readTextIfExists(fs, consentPath(path, host.path), BACKGROUND_CONTEXT);
    if (!raw || raw.length > 8192) return undefined;
    const consent: unknown = JSON.parse(raw).storyReviewConsent;
    if (!Value.Check(consentSchema, consent)) return undefined;
    const { text, settings } = await host.read();
    if (!text || !settings.review?.features?.story?.enabled || sha256(text) !== consent.configSha256) return undefined;
    return consent;
  } catch {
    return undefined;
  }
}

export async function writeStoryConsent(
  fs: FileSystem,
  config: string,
  storyReviewConsent: StoryReviewConsent | undefined,
  path: ConfigPath,
) {
  await writeFileAtomic(
    fs,
    consentPath(path, config),
    JSON.stringify({ storyReviewConsent }),
    BACKGROUND_CONTEXT,
    path,
  );
}
