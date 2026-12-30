import { t as translate } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  Badge,
  EmptyState,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { remoteSessionLabel } from '@agimon-ai/po-web-components/text';
import type { CSSProperties, ReactNode } from 'react';

import { DeviceAccessGuide } from './AccountSettings';
const meta = { title: 'Settings/Account settings', tags: ['style-system', 'mockup'] };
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
  title: ['Account settings', 'Cài đặt tài khoản', '账户设置'],
  description: ['Your sign-in for this org.', 'Thông tin đăng nhập của bạn cho tổ chức này.', '你在此组织的登录信息。'],
  email: ['Email', 'Email', '电子邮箱'],
  org: ['Organization', 'Tổ chức', '组织'],
  role: ['Role', 'Vai trò', '角色'],
  member: ['Member', 'Thành viên', '成员'],
  signOut: ['Sign out', 'Đăng xuất', '退出登录'],
  signingOut: ['Signing out…', 'Đang đăng xuất…', '正在退出…'],
  detail: [
    'Ends your sign-in in this browser. Your account settings stay saved.',
    'Kết thúc đăng nhập trong trình duyệt này. Cài đặt tài khoản vẫn được lưu.',
    '结束此浏览器中的登录。账户设置仍会保留。',
  ],
  error: [
    'Could not sign out. You are still signed in. Try again when you are ready.',
    'Chưa thể đăng xuất. Bạn vẫn đang đăng nhập. Hãy thử lại khi sẵn sàng.',
    '未能退出登录。你仍处于登录状态。准备好后可以重试。',
  ],
};
type Locale = 'en' | 'vi' | 'zh';
function translator(locale: Locale) {
  return (key: string) =>
    locale === 'en' ? translate(`cloudSettings.account.${key}`, copy[key][0]) : copy[key][locale === 'vi' ? 1 : 2];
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

function AccountStory({
  state = 'signedIn',
  locale = 'en',
}: {
  state?: 'signedIn' | 'signingOut' | 'failed';
  locale?: Locale;
}) {
  const t = translator(locale);
  const busy = state === 'signingOut';
  return (
    <Frame>
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>{t('title')}</SettingsTitle>
          <SettingsDescription>{t('description')}</SettingsDescription>
        </SettingsHeader>
        <SettingsCard>
          <dl className="grid gap-5 p-5">
            {[
              ['email', 'minh@example.com'],
              ['org', 'Acme Studio'],
              ['role', t('member')],
            ].map(([key, value]) => (
              <div key={key} className="flex flex-wrap justify-between gap-2">
                <dt className="text-po-dim">{t(key)}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </SettingsCard>
        <section className="flex flex-col gap-4" aria-busy={busy}>
          <p className="text-sm text-po-dim">{t('detail')}</p>
          {state === 'failed' && <EmptyState size="compact" tone="error" title={t('error')} />}
          <Button variant="outline" className="self-start" disabled={busy}>
            {t(busy ? 'signingOut' : state === 'failed' ? 'tryAgain' : 'signOut')}
          </Button>
        </section>
      </SettingsPage>
    </Frame>
  );
}
export const Playground = { render: () => <AccountStory /> };
export const SignedIn = { render: () => <AccountStory /> };
export const SigningOut = { render: () => <AccountStory state="signingOut" /> };
export const SignOutFailed = { render: () => <AccountStory state="failed" /> };
export const PlaygroundVi = { render: () => <AccountStory locale="vi" /> };
export const PlaygroundZh = { render: () => <AccountStory locale="zh" /> };

function DevicesTarget({ dark }: { dark: boolean }) {
  return (
    <Frame dark={dark}>
      <SettingsPage>
        <DeviceAccessGuide issuer="https://identity.po.example">
          {(category) =>
            category === 'sessions' ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  Alex’s iPhone <Badge>{remoteSessionLabel('device-key')}</Badge>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  Safari <Badge>{remoteSessionLabel('passkey')}</Badge>
                </div>
              </>
            ) : (
              <p>{category === 'names' ? 'Studio Mac' : 'Alex’s iPhone'}</p>
            )
          }
        </DeviceAccessGuide>
      </SettingsPage>
    </Frame>
  );
}
export const ProposedDevices = { render: () => <DevicesTarget dark={false} /> };
export const ProposedDevicesDark = { render: () => <DevicesTarget dark /> };
