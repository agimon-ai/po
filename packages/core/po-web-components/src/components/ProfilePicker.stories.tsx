/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. Every state is fixed data, so the story paints the same each time:
 * the trigger the launcher shows before the person has chosen anything, a made
 * choice, a list still loading, and a source that did not load. Alex carries an
 * inline avatar; every other profile row falls back to its initials.
 */
import { useState } from 'react';

import type { ProfileChoice, ProfilePickerProfile } from '../lib/profilePicker.ts';
import { ProfilePicker } from './ProfilePicker.tsx';

/** A fixed 16px two-tone PNG, inline like every profile avatar the picker draws. */
const AVATAR =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAIUlEQVR4nGPQtorBim76z8OKGEY10EQDLglcBo1qoIkGAIERQ5CK/H1oAAAAAElFTkSuQmCC';

const PROFILES: ProfilePickerProfile[] = [
  { name: 'work', sourceId: 'files' },
  { name: 'alex', identity: { name: 'Alex at Acme' }, sourceId: 'directory' },
  { name: 'welcome', identity: { name: 'Welcome desk' }, sourceId: 'directory' },
  {
    name: 'alex-design',
    identity: { name: 'Alex Rivera', role: 'Video & visual concepts', contact: 'alex@example.com', icon: AVATAR },
    sourceId: 'directory',
  },
  {
    name: 'sam',
    identity: { name: 'Sam Taylor', role: 'Direct outreach', contact: 'sam@example.com' },
    sourceId: 'directory',
  },
];

/** A person's own private profiles next to the org's shared ones, as Cloud lists them. */
const WITH_PRIVATE: ProfilePickerProfile[] = [
  { name: 'org:writer', identity: { name: 'Writer' }, sourceId: 'files' },
  { name: 'reviewer', identity: { name: 'My reviewer' }, sourceId: 'files', private: true },
  { name: 'sam', identity: { name: 'Sam Taylor', role: 'Direct outreach' }, sourceId: 'files', private: true },
];

const meta = { title: 'Components/ProfilePicker', component: ProfilePicker, tags: ['style-system', 'mockup'] };
export default meta;

function Frame({
  status = 'ready',
  profiles = PROFILES,
  initial,
  defaultProfile,
  defaultOpen,
}: {
  status?: 'loading' | 'ready' | 'unavailable';
  profiles?: ProfilePickerProfile[];
  initial?: ProfileChoice;
  defaultProfile?: string;
  defaultOpen?: boolean;
}) {
  const [value, setValue] = useState<ProfileChoice>(initial);
  return (
    <div className="h-[420px] w-[420px] max-w-full bg-po-bg p-6 font-sans text-po-text">
      <ProfilePicker
        profiles={profiles}
        status={status}
        value={value}
        onChange={setValue}
        defaultProfile={defaultProfile}
        defaultOpen={defaultOpen}
      />
    </div>
  );
}

/** Nothing chosen: the workspace default may apply. */
export const NothingChosen = { render: () => <Frame /> };
export const NamedProfile = { render: () => <Frame initial="alex" /> };
/** A persona shows its full name on the trigger; its role and address sit under it in the list. */
export const NamedPersona = { render: () => <Frame initial="alex-design" /> };
export const NoProfile = { render: () => <Frame initial={null} /> };
export const Loading = { render: () => <Frame status="loading" profiles={[]} /> };
export const SomeUnavailable = { render: () => <Frame status="unavailable" /> };
export const Unavailable = { render: () => <Frame status="unavailable" profiles={[]} /> };
/** Private profiles carry a Private mark; the default row names the profile it resolves to. */
export const PrivateProfilesOpen = {
  render: () => <Frame profiles={WITH_PRIVATE} defaultProfile="reviewer" defaultOpen />,
};
/** Nothing chosen and the saved default is private: the trigger names it and says who can see the session. */
export const PrivateDefault = { render: () => <Frame profiles={WITH_PRIVATE} defaultProfile="reviewer" /> };
/** A shared default reads the same way, without the private note. */
export const SharedDefault = { render: () => <Frame profiles={WITH_PRIVATE} defaultProfile="org:writer" /> };
/** A private profile chosen outright. */
export const PrivateChosen = { render: () => <Frame profiles={WITH_PRIVATE} initial="kit" /> };
