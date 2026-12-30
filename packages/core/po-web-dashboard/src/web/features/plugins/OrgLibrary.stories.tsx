// Design targets only. All actions are local previews.
import { StoryFrame } from '../../components/Story.fixture';
import { Preview, type Variant } from './CloudTarget.fixture';
import { themeStyle } from './plugins.fixture';

const meta = { title: 'Web/Plugins/Org library design', tags: ['style-system', 'mockup'] };
export default meta;

function Target(props: Variant) {
  return (
    <div
      style={themeStyle(props.dark ? 'dark' : 'light')}
      className="min-h-screen w-screen bg-po-bg font-sans text-po-text"
    >
      <StoryFrame className="mx-auto min-h-screen w-full max-w-5xl p-4 sm:p-6">
        <Preview {...props} />
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <Target /> };
export const AdminUpload = { render: () => <Target role="admin" review="upload" /> };
export const UploadAgentZip = { render: () => <Target review="zip" /> };
export const UploadPoTgz = { render: () => <Target role="admin" review="tgz" /> };
export const MemberList = { render: () => <Target role="member" /> };
export const MyPlugins = { render: () => <Target role="member" tab="mine" /> };
export const EnableReview = { render: () => <Target role="owner" review="enable" /> };
export const UpdateReview = { render: () => <Target role="admin" tab="mine" review="update" /> };
export const RemoveReview = { render: () => <Target role="admin" tab="mine" review="remove" /> };
export const DesktopMember = { render: () => <Target role="member" environment="desktop" /> };
export const DesktopEnableReview = { render: () => <Target role="member" environment="desktop" review="enable" /> };
export const DesktopUpdateReview = {
  render: () => <Target role="member" environment="desktop" tab="mine" review="update" />,
};
export const DesktopRemoveReview = {
  render: () => <Target role="member" environment="desktop" tab="mine" review="remove" />,
};
export const Empty = { render: () => <Target state="empty" /> };
export const MemberEmpty = { render: () => <Target role="member" state="empty" /> };
export const MyPluginsEmpty = { render: () => <Target role="member" tab="mine" state="empty" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const LoadFailed = { render: () => <Target state="error" /> };
export const Dark = { render: () => <Target dark /> };
export const SignedOut = { render: () => <Target role="member" environment="desktop" state="signed-out" /> };
export const SignedOutDark = { render: () => <Target role="member" environment="desktop" state="signed-out" dark /> };
export const Embedded = { render: () => <Target role="owner" environment="desktop" embedded /> };
export const EmbeddedSignedOut = {
  render: () => <Target role="member" environment="desktop" state="signed-out" embedded />,
};
export const PersonalLibrary = { render: () => <Target embedded storefront role="member" tab="personal" /> };
