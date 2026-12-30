import { t as translate } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  CheckIcon,
  ChevronDownIcon,
  Input,
  Label,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
  Textarea,
} from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

const meta = { title: 'Settings/Global settings design', tags: ['style-system', 'mockup'] };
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
  title: ['Global settings', 'Cài đặt toàn cục', '全局设置'],
  description: [
    'Settings for your membership in this org, not shared org defaults.',
    'Cài đặt cho tư cách thành viên của bạn trong tổ chức này, không phải mặc định chung.',
    '此组织中你的成员设置，并非组织共享的默认设置。',
  ],
  keys: [
    'Allowed keys: modes, subagents, web, native, person, and voice.language.',
    'Khóa được phép: modes, subagents, web, native, person và voice.language.',
    '允许的键：modes、subagents、web、native、person 和 voice.language。',
  ],
  person: [
    'Agents can read the person block. Changes reach new sessions. Maximum document size: 16 KiB.',
    'Tác tử có thể đọc khối person. Thay đổi áp dụng cho phiên mới. Tài liệu tối đa: 16 KiB.',
    '智能体可读取 person 块。更改将应用于新会话。文档上限为 16 KiB。',
  ],
  empty: ['No account settings yet', 'Chưa có cài đặt tài khoản', '尚无账户设置'],
  emptyHelp: [
    'Start with a small YAML document. For example, person.name tells agents what to call you.',
    'Bắt đầu với tài liệu YAML ngắn. Ví dụ, person.name cho tác tử biết tên bạn.',
    '从简短的 YAML 文档开始。例如，person.name 告诉智能体如何称呼你。',
  ],
  example: ['Worked example', 'Ví dụ minh họa', '示例'],
  yaml: ['Settings YAML', 'YAML cài đặt', '设置 YAML'],
  readOnly: [
    'Read-only on Desktop. Edit Global settings on the account site while signed in to this org.',
    'Chỉ đọc trên Desktop. Chỉnh sửa trên trang tài khoản khi đăng nhập vào tổ chức này.',
    '桌面端为只读。请登录此组织的账户网站编辑全局设置。',
  ],
  validation: [
    'The server rejected voice.language: expected a language tag, such as en. Your draft is kept.',
    'Máy chủ từ chối voice.language: cần mã ngôn ngữ, ví dụ en. Bản nháp vẫn được giữ.',
    '服务器拒绝了 voice.language：需要语言标签，例如 en。草稿已保留。',
  ],
  // Stage A target copy (structured form). Stage B moves these into the shipped catalogs.
  eyebrow: [
    'Global · Follows your account across computers',
    'Toàn cục · Đi theo tài khoản trên mọi máy',
    '全局 · 跟随你的账户在各台电脑间同步',
  ],
  heading: ['Account & preferences', 'Tài khoản và tùy chọn', '账户与偏好'],
  lede: [
    'Shared defaults for every computer signed into your account. Any host or workspace can override them.',
    'Mặc định dùng chung cho mọi máy đã đăng nhập tài khoản của bạn. Máy chủ hoặc không gian làm việc có thể ghi đè.',
    '登录你账户的每台电脑共用的默认设置。任何主机或工作区都可以覆盖。',
  ],
  name: ['Name', 'Tên', '名字'],
  nameHelp: [
    'How Po refers to you in new conversations.',
    'Cách Po gọi bạn trong cuộc trò chuyện mới.',
    'Po 在新对话中如何称呼你。',
  ],
  voice: ['Voice language', 'Ngôn ngữ giọng nói', '语音语言'],
  voiceHelp: [
    'Default spoken and transcription language on every computer.',
    'Ngôn ngữ nói và chép lời mặc định trên mọi máy.',
    '每台电脑上默认的口语和转写语言。',
  ],
  modes: ['Default modes', 'Chế độ mặc định', '默认模式'],
  modesHelp: [
    'Modes enabled when a host or workspace does not set its own.',
    'Chế độ được bật khi máy chủ hoặc không gian làm việc không tự đặt.',
    '主机或工作区未自行设置时启用的模式。',
  ],
  signIn: ['Account sign-in', 'Đăng nhập tài khoản', '账户登录'],
  signInHelp: [
    'Signed in as alex@example.com · Syncing with Studio Mac and Travel laptop.',
    'Đã đăng nhập là alex@example.com · Đồng bộ với Studio Mac và Travel laptop.',
    '已登录为 alex@example.com · 正在与 Studio Mac 和 Travel laptop 同步。',
  ],
  manage: ['Manage sign-in', 'Quản lý đăng nhập', '管理登录'],
  savePrefs: ['Save preferences', 'Lưu tùy chọn', '保存偏好'],
  advanced: ['Advanced: edit as YAML', 'Nâng cao: sửa dạng YAML', '高级：以 YAML 编辑'],
  readOnlyForm: [
    'Read-only on this computer. Change these on the web while signed in to Po; Manage sign-in opens it.',
    'Chỉ đọc trên máy này. Hãy đổi trên web khi đăng nhập Po; Quản lý đăng nhập sẽ mở trang đó.',
    '在此电脑上为只读。请登录 Po 后在网页上更改；“管理登录”会打开它。',
  ],
};
type Locale = 'en' | 'vi' | 'zh';
function translator(locale: Locale) {
  return (key: string) =>
    locale === 'en' ? translate(`cloudSettings.global.${key}`, copy[key][0]) : copy[key][locale === 'vi' ? 1 : 2];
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

type State = 'empty' | 'editing' | 'saving' | 'saved' | 'conflict' | 'validation' | 'readOnly';
const example = 'person:\n  name: Alex\nvoice:\n  language: en\nmodes: [plan, code]\n';

function FormRow({
  label,
  help,
  children,
  wrap,
}: {
  label: string;
  help: string;
  children: ReactNode;
  wrap?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border-soft px-5 py-4 last:border-b-0">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-base font-semibold text-po-hi">{label}</span>
        <span className="text-sm text-po-dim">{help}</span>
      </div>
      <div className={wrap ? 'flex basis-full gap-2' : 'w-56'}>{children}</div>
    </div>
  );
}

/** Stage A target: a structured Global form; YAML stays one disclosure away for power users. */
function GlobalStory({ state = 'empty', locale = 'en', dark }: { state?: State; locale?: Locale; dark?: boolean }) {
  const t = translator(locale);
  const busy = state === 'saving';
  const readOnly = state === 'readOnly';
  const empty = state === 'empty';
  const locked = readOnly || busy;
  return (
    <Frame {...(dark === undefined ? {} : { dark })}>
      <SettingsPage>
        <SettingsHeader>
          <p className="text-sm text-po-dim">{t('eyebrow')}</p>
          <SettingsTitle>{t('heading')}</SettingsTitle>
          <SettingsDescription>{t('lede')}</SettingsDescription>
        </SettingsHeader>
        {readOnly && (
          <p role="status" className="text-sm text-po-dim">
            {t('readOnlyForm')}
          </p>
        )}
        <div className="rounded-lg border border-po-border bg-po-panel">
          <FormRow label={t('name')} help={t('nameHelp')}>
            <Input
              aria-label={t('name')}
              defaultValue={empty ? '' : 'Alex'}
              placeholder={empty ? 'Alex' : undefined}
              readOnly={locked}
              className="w-full"
            />
          </FormRow>
          <FormRow label={t('voice')} help={t('voiceHelp')}>
            <Button
              variant="outline"
              size="sm"
              disabled={locked}
              aria-invalid={state === 'validation'}
              className="w-full justify-between aria-invalid:border-po-red"
            >
              {empty ? 'Not set' : 'English (en)'}
              <ChevronDownIcon aria-hidden className="size-4" />
            </Button>
          </FormRow>
          <FormRow label={t('modes')} help={t('modesHelp')} wrap>
            {['Plan', 'Code', 'Help'].map((mode) => {
              const on = !empty && mode !== 'Help';
              return (
                <Button
                  key={mode}
                  variant="outline"
                  size="sm"
                  aria-pressed={on}
                  disabled={locked}
                  className="min-h-11 gap-1 rounded-full aria-pressed:border-po-edge-green aria-pressed:bg-po-tint-green aria-pressed:text-po-green sm:min-h-8"
                >
                  {on ? <CheckIcon aria-hidden className="size-3.5" /> : null}
                  {mode}
                </Button>
              );
            })}
          </FormRow>
          <FormRow label={t('signIn')} help={t('signInHelp')}>
            <Button variant="outline" size="sm" className="w-full">
              {t('manage')}
            </Button>
          </FormRow>
        </div>
        <p
          id="global-status"
          role={state === 'validation' ? 'alert' : 'status'}
          data-invalid={state === 'validation'}
          className="text-sm text-po-dim data-[invalid=true]:text-po-red"
        >
          {['saving', 'saved', 'conflict', 'validation'].includes(state) ? t(state) : ''}
        </p>
        {!readOnly && (
          <div className="flex flex-wrap gap-3">
            <Button variant="primary" disabled={busy || ['saved', 'conflict', 'validation'].includes(state)}>
              {t(busy ? 'saving' : 'savePrefs')}
            </Button>
            {state === 'conflict' ? (
              <Button variant="outline" disabled={busy}>
                {t('reload')}
              </Button>
            ) : null}
          </div>
        )}
        <details open={state === 'validation'} className="text-sm text-po-dim">
          <summary className="cursor-pointer select-none">{t('advanced')}</summary>
          <div className="mt-3 flex flex-col gap-2">
            <Label htmlFor="global-yaml">{t('yaml')}</Label>
            <Textarea
              id="global-yaml"
              className="min-h-40 font-mono"
              defaultValue={empty ? '' : state === 'validation' ? 'voice:\n  language: 42\n' : example}
              readOnly={locked}
              aria-invalid={state === 'validation'}
              aria-describedby="global-status"
            />
            <p>{t('keys')}</p>
          </div>
        </details>
      </SettingsPage>
    </Frame>
  );
}
export const Playground = { render: () => <GlobalStory state="editing" /> };
export const Empty = { render: () => <GlobalStory state="empty" /> };
export const Editing = { render: () => <GlobalStory state="editing" /> };
export const Saving = { render: () => <GlobalStory state="saving" /> };
export const Saved = { render: () => <GlobalStory state="saved" /> };
export const Conflict = { render: () => <GlobalStory state="conflict" /> };
export const ValidationError = { render: () => <GlobalStory state="validation" /> };
export const ReadOnlyDesktop = { render: () => <GlobalStory state="readOnly" /> };
export const PlaygroundVi = { render: () => <GlobalStory state="editing" locale="vi" /> };
export const PlaygroundZh = { render: () => <GlobalStory state="editing" locale="zh" /> };
export const Dark = { render: () => <GlobalStory state="editing" dark /> };
