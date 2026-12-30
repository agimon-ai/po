import { STARTER_POS, type StarterPo } from './starterPos';

/** Fetch-shaped and step-up aware: the browser's `fetchWithStepUp` or the phone's sealed transport. */
type Request = (input: string, init?: RequestInit) => Promise<Response>;

// Hosted onboarding creates private profiles that launch under bare aliases. Local hosts ignore the scope query.
const PROFILE_ROUTE = '/api/plugins/profile/profiles?scope=member';
const LAUNCH_PROFILES_ROUTE = '/api/plugins/profile/launch-profiles';
const ME_ROUTE = '/api/plugins/profile/me';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** The profile names this host can start, which include each ready-made Po's alias; undefined when unreadable. */
export async function readProfileNames(request: Request): Promise<ReadonlySet<string> | undefined> {
  try {
    const read = await request(LAUNCH_PROFILES_ROUTE);
    const body: unknown = read.ok ? await read.json().catch(() => undefined) : undefined;
    const profiles = typeof body === 'object' && body !== null && 'profiles' in body ? body.profiles : undefined;
    if (!Array.isArray(profiles)) return undefined;
    return new Set(
      profiles.flatMap((profile: unknown) =>
        typeof profile === 'object' && profile !== null && 'name' in profile && typeof profile.name === 'string'
          ? [profile.name]
          : [],
      ),
    );
  } catch {
    return undefined;
  }
}

/**
 * Creates the Po as a coordinator profile with its panda and personality, or keeps an existing
 * launchable profile at that alias. Answers whether the Po is ready.
 */
export async function createStarterProfile(
  po: StarterPo,
  request: Request,
  avatarPngBase64?: string,
): Promise<boolean> {
  let response: Response;
  try {
    response = await request(PROFILE_ROUTE, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        alias: po.alias,
        displayName: po.name,
        preset: po.persona,
        createOnly: true,
        ...(avatarPngBase64 === undefined ? {} : { avatarPngBase64 }),
      }),
    });
  } catch {
    return false;
  }
  if (response.ok) return true;
  const body: unknown = await response.json().catch(() => undefined);
  const message = typeof body === 'object' && body !== null && 'error' in body ? String(body.error) : '';
  if (response.status !== 409 || !message.includes('taken')) return false;
  // Confirm the alias resolves to a launchable profile before treating a collision as ready.
  return (await readProfileNames(request))?.has(po.alias) === true;
}

/**
 * Ensures all starter Po profiles exist on this host, chosen Po first, skipping any already
 * launchable aliases so existing profiles stay untouched. Answers the first Po that failed, or
 * undefined once all five are ready.
 */
export async function ensureStarterProfiles(
  chosen: StarterPo,
  request: Request,
  loadAvatar: (po: StarterPo) => Promise<string | undefined>,
): Promise<StarterPo | undefined> {
  const existing = await readProfileNames(request);
  const ordered = [chosen, ...STARTER_POS.filter((entry) => entry.id !== chosen.id)];
  for (const po of ordered) {
    if (existing?.has(po.alias)) continue;
    const avatar = await loadAvatar(po).catch(() => undefined);
    if (!(await createStarterProfile(po, request, avatar))) return po;
  }
  return undefined;
}

interface PersonProfile {
  id: string;
  revision: number;
  name: string;
  role: string;
  objective: string;
  aboutMe: string;
  source?: 'global' | 'account';
  hash?: string;
}

function isPersonProfile(body: unknown): body is PersonProfile {
  if (typeof body !== 'object' || body === null) return false;
  const profile = body as Record<string, unknown>;
  return (
    typeof profile.id === 'string' &&
    typeof profile.revision === 'number' &&
    ['name', 'role', 'objective', 'aboutMe'].every((key) => typeof profile[key] === 'string')
  );
}

/**
 * The name on the person's profile, and whether it is synced from Global settings (and so changed
 * there). Undefined when this host keeps no profile for this caller or the read failed.
 */
export async function readPersonName(request: Request): Promise<{ name: string; synced: boolean } | undefined> {
  try {
    const read = await request(ME_ROUTE);
    const profile: unknown = read.ok ? await read.json().catch(() => undefined) : undefined;
    return isPersonProfile(profile) ? { name: profile.name, synced: profile.source === 'global' } : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Keeps the name and interests on the person's profile, where every Po reads them. Fields left empty
 * keep what the profile already says. Answers whether they were kept (or had nowhere to go).
 */
export async function saveStarterAboutYou(name: string, interests: string, request: Request): Promise<boolean> {
  if (name.trim() === '' && interests.trim() === '') return true;
  try {
    const read = await request(ME_ROUTE);
    // A host without the profile plugin, or one that keeps the person's profile from this caller (a phone
    // paired without an account), has nowhere to keep them; the first session still uses them.
    if (read.status === 404 || read.status === 403) return true;
    const profile: unknown = await read.json().catch(() => undefined);
    if (!read.ok || !isPersonProfile(profile)) return false;
    // Global settings own the text of a synced profile, so it is changed there, not here.
    if (profile.source === 'global') return true;
    const saved = await request(ME_ROUTE, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        name: name.trim() || profile.name,
        role: profile.role,
        objective: profile.objective,
        aboutMe: interests.trim() || profile.aboutMe,
        expectedRevision: profile.revision,
        expectedProfileId: profile.id,
        ...(profile.source === 'account' ? { expectedHash: profile.hash } : {}),
      }),
    });
    return saved.ok;
  } catch {
    return false;
  }
}
