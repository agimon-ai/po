import {
  commitGlobalProfileRootAsync,
  editProfileSidecarText,
  loadProfilesAsync,
  planGlobalProfileRootAsync,
  ProfileCatalogChangedError,
} from '@agimon-ai/po-config/profiles';
import { pathExists, removePath, writeFileAtomic } from '@agimon-ai/po-core/platform';
import { PROFILE_ICON_MAX_DATA_URL_LENGTH, type ProfileIconMimeType } from '@agimon-ai/po-core/profileIdentity';

import { PERSONA_PRESETS } from '../../constants/personaPresets';
import { ProfileCreationError } from '../../dataTypes/profileCreationErrors';
import type { CreateProfileDependencies, CreateProfileRequest } from './type';

const AGENTS_ROOT = 'agents';
const AVATAR_FILE = 'avatar.png';
const COORDINATOR_ROLE = 'coordinator';
const NOTES_HEADING = '## Notes from the person';
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL_PREFIX = /^data:[a-z]+\/[a-z0-9.+-]+;base64,/i;
const INVALID_AVATAR = 'Avatar must be a PNG, JPEG, GIF or WebP image of at most 256 KiB';

const startsWith = (bytes: Uint8Array, offset: number, expected: readonly number[] | string): boolean => {
  const values =
    typeof expected === 'string'
      ? Array.from({ length: expected.length }, (_, index) => expected.charCodeAt(index))
      : expected;
  return bytes.length >= offset + values.length && values.every((value, index) => bytes[offset + index] === value);
};

/** Magic bytes, never the declared type. SVG has no entry: it executes script when the cockpit renders it. */
const SIGNATURES: readonly { readonly mime: ProfileIconMimeType; readonly test: (bytes: Uint8Array) => boolean }[] = [
  { mime: 'image/png', test: (bytes) => startsWith(bytes, 0, [137, 80, 78, 71, 13, 10, 26, 10]) },
  { mime: 'image/jpeg', test: (bytes) => startsWith(bytes, 0, [0xff, 0xd8, 0xff]) },
  { mime: 'image/gif', test: (bytes) => startsWith(bytes, 0, 'GIF8') },
  { mime: 'image/webp', test: (bytes) => startsWith(bytes, 0, 'RIFF') && startsWith(bytes, 8, 'WEBP') },
];

/** Decoded avatar bytes the profile loader will keep: an allowed image within its data URL bound. */
export function validateProfileAvatar(encoded: string): { bytes: Uint8Array; dataUrl: string } {
  const base64 = encoded.replace(DATA_URL_PREFIX, '').replace(/\s/g, '');
  if (!BASE64_PATTERN.test(base64)) throw new ProfileCreationError({ status: 422, message: INVALID_AVATAR });
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  } catch {
    throw new ProfileCreationError({ status: 422, message: INVALID_AVATAR });
  }
  const mime = SIGNATURES.find((signature) => signature.test(bytes))?.mime;
  const dataUrlLength = `data:${mime};base64,`.length + Math.ceil(bytes.length / 3) * 4;
  if (!mime || dataUrlLength > PROFILE_ICON_MAX_DATA_URL_LENGTH)
    throw new ProfileCreationError({ status: 422, message: INVALID_AVATAR });
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { bytes, dataUrl: `data:${mime};base64,${btoa(binary)}` };
}

function profileMarkdown(displayName: string, hasAvatar: boolean): string {
  // A JSON string is a valid YAML double-quoted scalar, so any display name stays one value.
  return [
    '---',
    `name: ${JSON.stringify(displayName)}`,
    ...(hasAvatar ? [`icon: ${AVATAR_FILE}`] : []),
    `role: ${COORDINATOR_ROLE}`,
    '---',
    '',
  ].join('\n');
}

function soulMarkdown(soul: string, note: string | undefined): string {
  return note ? `${soul}\n\n${NOTES_HEADING}\n\n${note}\n` : `${soul}\n`;
}

/**
 * Creates `~/.po/agents/<alias>` from a preset and makes sure `~/.po/profiles.yaml` lists `agents`.
 * A coordinator this endpoint made earlier under that alias is rewritten with the new choices, so a person who
 * restarts onboarding can keep their agent's name; any other profile owning the alias still refuses.
 *
 * The profiles.yaml change is planned first, so an invalid file stops before anything is written, and committed
 * last against the text it was computed from: a concurrent edit removes the new persona again and refuses.
 */
export async function createPersonaProfile(
  dependencies: CreateProfileDependencies,
  request: CreateProfileRequest,
): Promise<{ name: string; updated: boolean }> {
  const { path, fs, homeDirectory, context, environment } = dependencies;
  const displayName = request.displayName.trim();
  if (!displayName) throw new ProfileCreationError({ status: 422, message: 'Display name is required' });
  const preset = PERSONA_PRESETS.find(({ id }) => id === request.preset);
  if (!preset) throw new ProfileCreationError({ status: 422, message: 'Unknown persona preset' });
  const avatar =
    request.avatarPngBase64 === undefined ? undefined : validateProfileAvatar(request.avatarPngBase64).bytes;

  let plan;
  let profiles;
  try {
    plan = await planGlobalProfileRootAsync(fs, homeDirectory, AGENTS_ROOT, context, environment, path);
    // The personal profiles.yaml sits in Po's home: read from there, not `$HOME`, so the alias check sees this host's catalog.
    profiles = await loadProfilesAsync(fs, path.dirname(plan.filePath), context, homeDirectory, environment, path);
  } catch {
    throw new ProfileCreationError({ status: 500, message: 'Profile configuration is unavailable' });
  }
  const personaDirectory = path.join(path.dirname(plan.filePath), AGENTS_ROOT, request.alias);
  const existing = profiles.find(({ name }) => name === request.alias);
  const updated =
    request.createOnly !== true &&
    existing?.identity?.role === COORDINATOR_ROLE &&
    path.resolve(existing.personaRoot, existing.persona) === personaDirectory;
  if (!updated && (existing || (await pathExists(fs, personaDirectory, context))))
    throw new ProfileCreationError({ status: 409, message: 'Profile alias is taken' });

  try {
    if (avatar) await writeFileAtomic(fs, path.join(personaDirectory, AVATAR_FILE), avatar, context, path);
    await writeFileAtomic(
      fs,
      path.join(personaDirectory, 'SOUL.md'),
      soulMarkdown(preset.soul, request.note?.trim()),
      context,
      path,
    );
    await writeFileAtomic(
      fs,
      path.join(personaDirectory, 'profile.md'),
      profileMarkdown(displayName, avatar !== undefined),
      context,
      path,
    );
    if (request.playbook?.trim())
      await writeFileAtomic(
        fs,
        path.join(personaDirectory, 'AGENTS.md'),
        `${request.playbook.trim()}\n`,
        context,
        path,
      );
    if (request.wake) {
      let sidecar: string | undefined;
      try {
        sidecar = editProfileSidecarText({ text: undefined, name: request.alias, edit: { wake: request.wake } });
      } catch {
        throw new ProfileCreationError({ status: 422, message: 'Check-in schedule is invalid' });
      }
      if (sidecar !== undefined)
        await writeFileAtomic(fs, path.join(personaDirectory, 'profile.yaml'), sidecar, context, path);
    }
    await commitGlobalProfileRootAsync(fs, plan, context, path);
  } catch (error) {
    // Never delete a persona this call did not create.
    if (!updated) await removePath(fs, personaDirectory, context);
    if (error instanceof ProfileCatalogChangedError)
      throw new ProfileCreationError({ status: 409, message: 'Profile configuration changed. Try again.' });
    throw error;
  }
  return { name: request.alias, updated };
}
