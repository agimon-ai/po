import { t as translate } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties, ReactNode } from 'react';

import { AccountMyProfile } from './MyProfile';

const meta = { title: 'Web/Profile/MyProfile', tags: ['style-system', 'mockup'] };
export default meta;

// Pure locale fixtures. The same keys are in the shipped en, vi and zh catalogs.
const copy: Record<string, readonly string[]> = {
  save: ['Save', 'Lưu', '保存'],
  discard: ['Discard', 'Bỏ thay đổi', '放弃更改'],
  reload: ['Reload', 'Tải lại', '重新加载'],
  saving: ['Saving…', 'Đang lưu…', '正在保存…'],
  saved: [
    'Saved. Changes reach new sessions.',
    'Đã lưu. Thay đổi áp dụng cho phiên mới.',
    '已保存。更改将应用于新会话。',
  ],
  conflict: [
    'Another tab saved first. Your draft is kept. Reload to review the latest version before replacing your draft.',
    'Một thẻ khác đã lưu trước. Bản nháp vẫn được giữ. Tải lại để xem bản mới nhất trước khi thay bản nháp.',
    '另一个标签页已先保存。草稿已保留。重新加载以查看最新版本，再决定是否替换草稿。',
  ],
  scope: [
    'Stored in your account for this org. Visible to agents. Changes reach new sessions.',
    'Lưu trong tài khoản của bạn cho tổ chức này. Tác tử có thể đọc. Thay đổi áp dụng cho phiên mới.',
    '保存在你于此组织的账户中。智能体可读取。更改将应用于新会话。',
  ],
  tryAgain: ['Try again', 'Thử lại', '重试'],
  title: ['My profile', 'Hồ sơ của tôi', '我的资料'],
  description: [
    'Help Po work with you, your way.',
    'Giúp Po làm việc theo cách của bạn.',
    '让 Po 按你的方式与你协作。',
  ],
  avatar: ['Account avatar', 'Ảnh đại diện tài khoản', '账户头像'],
  upload: ['Upload image', 'Tải ảnh lên', '上传图片'],
  replace: ['Replace image', 'Thay ảnh', '替换图片'],
  remove: ['Remove image', 'Xóa ảnh', '移除图片'],
  imageHelp: [
    'Images only. Your avatar is stored separately from your profile settings.',
    'Chỉ dùng ảnh. Ảnh đại diện được lưu riêng với cài đặt hồ sơ.',
    '仅支持图片。头像与资料设置分开保存。',
  ],
  sizeError: [
    'This image exceeds the upload size limit. Choose a smaller image.',
    'Ảnh vượt giới hạn dung lượng tải lên. Hãy chọn ảnh nhỏ hơn.',
    '图片超出上传大小限制。请选择更小的图片。',
  ],
  typeError: [
    'This file is not an image. Choose an image instead.',
    'Tệp này không phải ảnh. Hãy chọn một ảnh.',
    '此文件不是图片。请选择图片文件。',
  ],
  name: ['Name', 'Tên', '姓名'],
  role: ['Role', 'Vai trò', '角色'],
  objective: ['Objective', 'Mục tiêu', '目标'],
  about: ['About me', 'Về tôi', '关于我'],
  error: [
    'Your profile could not be saved. Your draft is kept.',
    'Không thể lưu hồ sơ. Bản nháp vẫn được giữ.',
    '无法保存资料。草稿已保留。',
  ],
};
type Locale = 'en' | 'vi' | 'zh';
function translator(locale: Locale) {
  return (key: string) =>
    locale === 'en' ? translate(`cloudSettings.profile.${key}`, copy[key][0]) : copy[key][locale === 'vi' ? 1 : 2];
}
function Frame({ children, dark }: { children: ReactNode; dark?: boolean }) {
  // Deterministic review matrix: wide Bloom, narrow Nord. This wrapper is story-only.
  const scheme = dark ?? window.innerWidth < 640;
  const theme = builtinTheme(scheme ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-base text-po-text"
      style={{ ...themeCssVariables(theme!), colorScheme: scheme ? 'dark' : 'light' } as CSSProperties}
    >
      <div className="mx-auto max-w-3xl">{children}</div>
    </div>
  );
}

type State = 'loaded' | 'empty' | 'saving' | 'saved' | 'conflict' | 'error' | 'sizeError' | 'typeError';
function ProfileStory({ state = 'loaded', locale = 'en', dark }: { state?: State; locale?: Locale; dark?: boolean }) {
  const empty = state === 'empty';
  const t = translator(locale);
  return (
    <Frame dark={dark}>
      <AccountMyProfile
        accountBacked
        dirty
        avatarError={state === 'sizeError' || state === 'typeError'}
        translate={(key, fallback) =>
          key.startsWith('cloudSettings.profile.') ? t(key.slice('cloudSettings.profile.'.length)) : fallback
        }
        draft={{
          name: empty ? '' : 'Minh Le',
          occupation: empty ? '' : 'Product designer',
          objective: empty ? '' : 'Make thoughtful tools that give people time back.',
          aboutMe: empty ? '' : 'I prefer concise answers and a clear next step.',
        }}
        avatar={empty ? null : 'fixture-image-fallback'}
        status={
          state === 'saving'
            ? 'saving'
            : state === 'saved'
              ? 'saved'
              : state === 'conflict'
                ? 'conflict'
                : ['error', 'sizeError', 'typeError'].includes(state)
                  ? 'failed'
                  : 'idle'
        }
        message={state === 'sizeError' || state === 'typeError' ? t(state) : undefined}
        onChange={() => {}}
        onSave={() => {}}
        onRetry={() => {}}
        onReviewLatest={() => {}}
        onKeepDraft={() => {}}
        onUseLatest={() => {}}
        onChooseImage={() => {}}
        onRemoveImage={() => {}}
      />
    </Frame>
  );
}

export const Playground = { render: () => <ProfileStory state="loaded" /> };
export const Empty = { render: () => <ProfileStory state="empty" /> };
export const Prefilled = { render: () => <ProfileStory state="loaded" /> };
export const Saving = { render: () => <ProfileStory state="saving" /> };
export const ValidationError = { render: () => <ProfileStory state="typeError" /> };
export const Conflict = { render: () => <ProfileStory state="conflict" /> };
export const Unavailable = { render: () => <ProfileStory state="error" /> };
export const Loading = { render: () => <ProfileStory state="saving" /> };
export const LongContent = { render: () => <ProfileStory state="loaded" /> };
export const Dark = { render: () => <ProfileStory state="loaded" /> };
export const Synced = { render: () => <ProfileStory state="loaded" /> };
export const Loaded = { render: () => <ProfileStory state="loaded" /> };
export const Saved = { render: () => <ProfileStory state="saved" /> };
export const Error = { render: () => <ProfileStory state="error" /> };
export const AvatarUpload = { render: () => <ProfileStory state="empty" /> };
export const AvatarReplace = { render: () => <ProfileStory state="loaded" /> };
export const AvatarRemoved = { render: () => <ProfileStory state="empty" /> };
export const AvatarSizeError = { render: () => <ProfileStory state="sizeError" /> };
export const AvatarTypeError = { render: () => <ProfileStory state="typeError" /> };
export const PlaygroundVi = { render: () => <ProfileStory locale="vi" /> };
export const PlaygroundZh = { render: () => <ProfileStory locale="zh" /> };
