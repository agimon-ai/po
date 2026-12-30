import { storyTheme } from '../../components/Story.fixture.tsx';
import { parseSharingAccess } from '../../lib/sessionSharing';
import { SessionInventoryView, type InventoryRow } from './SessionInventoryView';
import { SessionSharingView } from './SessionSharingView';

const owner = { subject: 'alex', name: 'Alex Chen', email: 'alex@example.com', you: true };
const readers = ['Ari Patel', 'Jules Nguyen', 'Mina Ali', 'Priya Shah'].map((name) => ({
  name,
  subject: name.split(' ')[0]!,
  email: name.split(' ')[0] + '@example.com',
}));
// Fixture responses only. Never request /access or a roster from a story.
const privateAccess = parseSharingAccess({
  level: 'own',
  visibility: 'private',
  owner: { issuer: 'https://example.com', subject: owner.subject, org: 'studio' },
  view: [],
  interact: [],
});
const sharedAccess = parseSharingAccess({
  ...privateAccess,
  namedOnly: true,
  crossPersonChat: true,
  view: readers.map((person) => person.subject),
});
const rows: InventoryRow[] = [
  { id: '0', name: 'Build notes', host: 'This Mac', remote: 'Your phone', access: privateAccess },
  { id: '1', name: 'Release checklist', host: 'Cloud', remote: 'Cloud sign-in', access: sharedAccess, readers },
  { id: '2', name: 'Design review', host: 'Cloud', remote: 'Cloud sign-in', access: privateAccess },
  { id: '3', name: 'Research', host: 'This Mac', remote: 'Off', access: undefined },
];
function Inventory({
  initial,
  dark = false,
  crossPerson = false,
}: {
  initial?: number;
  dark?: boolean;
  crossPerson?: boolean;
}) {
  const theme = storyTheme(dark ? 'dark' : 'light');
  return (
    <SessionInventoryView
      rows={rows}
      initial={initial?.toString()}
      theme={theme}
      review={
        crossPerson
          ? (active, close) =>
              active.access === sharedAccess ? (
                <SessionSharingView
                  open
                  readOnly
                  namedOnly
                  sessionName={active.name}
                  hostName="Cloud"
                  teamName="Studio"
                  owner={owner}
                  people={[owner, ...readers]}
                  draft={{
                    visibility: 'private',
                    grants: Object.fromEntries(readers.map((person) => [person.subject, 'view' as const])),
                  }}
                  style={theme}
                  onClose={close}
                  onDraft={() => undefined}
                  onSave={() => undefined}
                />
              ) : null
          : undefined
      }
    />
  );
}
export const meta = { title: 'Web/Sessions/SessionInventory', component: Inventory, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <Inventory crossPerson /> };
export const MacPrivate = { render: () => <Inventory initial={0} /> };
export const CloudShared = { render: () => <Inventory initial={1} crossPerson /> };
export const SharingDisabled = { render: () => <Inventory initial={1} /> };
export const UnknownAccess = { render: () => <Inventory initial={3} /> };
export const Dark = { render: () => <Inventory dark crossPerson /> };
