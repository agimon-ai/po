import { t as translate } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Label,
  LockIcon,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

type Locale = 'en' | 'vi' | 'zh';
// This package has no locale catalogs. These story-only translations keep the targets deterministic.
const messages: Record<Exclude<Locale, 'en'>, Record<string, string>> = {
  vi: {
    title: 'Thông tin xác thực',
    description: 'Chọn bí mật cho hồ sơ tác nhân này. Giá trị không bao giờ xuất hiện ở đây.',
    preview: 'Bản xem trước thiết kế. Không lưu thay đổi.',
    privateProfile: 'Hồ sơ riêng tư',
    orgProfile: 'Hồ sơ tổ chức',
    orgHelp: 'Hồ sơ tổ chức chỉ dùng bí mật của tổ chức, nên bí mật riêng tư không được liệt kê.',
    privateHelp: 'Hồ sơ riêng tư có thể dùng bí mật của bạn và bí mật được tổ chức cho phép.',
    available: 'Bí mật có sẵn',
    personal: 'Riêng tư',
    org: 'Tổ chức',
    personalName: 'Tài khoản nghiên cứu của tôi',
    personalDescription: 'Đọc nghiên cứu đã lưu trong tài khoản của tôi.',
    orgName: 'Kho phát hành',
    orgDescription: 'Xuất bản gói đã được duyệt vào kho của tổ chức.',
    purpose: 'Mục đích',
    purposeValue: 'Xuất bản các bản phát hành đã được duyệt',
    sites: 'Trang web được phép',
    sitesHelp: 'Chỉ các nguồn này được phép nhận thông tin xác thực.',
    add: 'Thêm tham chiếu',
    selected: 'Tham chiếu đã chọn',
    missing: 'Thiếu',
    missingHelp: 'Bí mật được tham chiếu không còn khả dụng. Chọn bí mật khác hoặc xóa tham chiếu trước khi sử dụng.',
    referenceHelp: 'Chỉ lưu tham chiếu, mục đích và trang web được phép. Không sao chép giá trị bí mật.',
  },
  zh: {
    title: '凭据',
    description: '为此智能体配置选择密钥。此处从不显示密钥值。',
    preview: '设计预览。不会保存更改。',
    privateProfile: '私有配置',
    orgProfile: '组织配置',
    orgHelp: '组织配置只能使用组织密钥，因此不列出私有密钥。',
    privateHelp: '私有配置可以使用你自己的密钥和组织允许的密钥。',
    available: '可用密钥',
    personal: '私有',
    org: '组织',
    personalName: '我的研究账户',
    personalDescription: '读取我自己账户中保存的研究。',
    orgName: '发布仓库',
    orgDescription: '将已批准的软件包发布到组织仓库。',
    purpose: '用途',
    purposeValue: '发布已批准的版本',
    sites: '允许的网站',
    sitesHelp: '只有这些来源可以接收此凭据。',
    add: '添加引用',
    selected: '已选引用',
    missing: '缺失',
    missingHelp: '引用的密钥已不可用。使用前请选择其他密钥或移除此引用。',
    referenceHelp: '仅保存引用、用途和允许的网站，不复制密钥值。',
  },
};

function Frame({ children, locale }: { children: ReactNode; locale: Locale }) {
  return (
    <>
      {([false, true] as const).map((dark) => (
        <div
          key={String(dark)}
          lang={locale}
          style={
            {
              ...themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!),
              colorScheme: dark ? 'dark' : 'light',
            } as CSSProperties
          }
          data-dark={dark}
          className="hidden min-h-screen w-screen bg-po-bg p-4 text-po-text data-[dark=true]:block sm:p-6 sm:data-[dark=false]:block sm:data-[dark=true]:hidden"
        >
          <div className="mx-auto max-w-2xl">{children}</div>
        </div>
      ))}
    </>
  );
}

function Target({
  org = false,
  missing = false,
  locale = 'en',
}: {
  org?: boolean;
  missing?: boolean;
  locale?: Locale;
}) {
  const t = (key: string, fallback: string) =>
    translate(`profile.credentials.${key}`, locale === 'en' ? fallback : (messages[locale][key] ?? fallback));
  const options = [
    ...(!org
      ? [
          {
            id: 'member',
            name: t('personalName', 'My research account'),
            description: t('personalDescription', 'Read research saved in my own account.'),
            scope: t('personal', 'Private'),
          },
        ]
      : []),
    {
      id: 'org',
      name: t('orgName', 'Release registry'),
      description: t('orgDescription', 'Publish approved packages to the org registry.'),
      scope: t('org', 'Org'),
    },
  ];
  return (
    <Frame locale={locale}>
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>{t('title', 'Credentials')}</SettingsTitle>
          <SettingsDescription>
            {t('description', 'Choose secrets for this agent profile. Values never appear here.')}
          </SettingsDescription>
          <SettingsNote>{t('preview', 'Design preview. Changes are not saved.')}</SettingsNote>
        </SettingsHeader>
        <Badge>{org ? t('orgProfile', 'Org profile') : t('privateProfile', 'Private profile')}</Badge>
        <SettingsNote>
          {org
            ? t('orgHelp', 'Org profiles can only use org secrets, so private secrets are not listed.')
            : t('privateHelp', 'Private profiles can use your own secrets and secrets the org allows.')}
        </SettingsNote>
        <section className="space-y-3" aria-label={t('selected', 'Selected references')}>
          <h3 className="text-base font-medium text-po-hi">{t('selected', 'Selected references')}</h3>
          <div className="flex flex-wrap gap-2">
            <Badge>
              <LockIcon aria-hidden className="size-3" />
              {t('orgName', 'Release registry')} · {t('org', 'Org')}
            </Badge>
            {missing ? (
              <Badge>
                {t('missingName', 'Previous release registry')} · {t('missing', 'Missing')}
              </Badge>
            ) : null}
          </div>
          <SettingsNote>
            {t('referenceHelp', 'Only the reference, purpose and allowed sites are saved. No secret value is copied.')}
          </SettingsNote>
          {missing ? (
            <EmptyState
              size="compact"
              icon={<LockIcon />}
              title={t('missing', 'Missing')}
              description={t(
                'missingHelp',
                'The referenced secret is no longer available. Choose another secret or remove the reference before use.',
              )}
            />
          ) : null}
        </section>
        <section className="space-y-3">
          <h3 className="text-base font-medium text-po-hi">{t('available', 'Available secrets')}</h3>
          <Tabs defaultValue="org" className="flex flex-col gap-4">
            <TabsList aria-label={t('available', 'Available secrets')} className="flex-col items-stretch gap-2">
              {options.map((option) => (
                <TabsTrigger
                  key={option.id}
                  value={option.id}
                  className="w-full items-start justify-between gap-3 border border-po-border p-3 text-left"
                >
                  <span className="min-w-0">
                    <span className="block">{option.name}</span>
                    <span className="block text-sm font-normal text-po-dim">{option.description}</span>
                  </span>
                  <Badge>{option.scope}</Badge>
                </TabsTrigger>
              ))}
            </TabsList>
            {options.map((option) => (
              <TabsContent key={option.id} value={option.id}>
                <SettingsCard className="space-y-4 p-4">
                  <p className="text-base font-medium text-po-hi">{option.name}</p>
                  <div className="space-y-2">
                    <Label className="flex flex-col items-stretch gap-2">
                      {t('purpose', 'Purpose')}
                      <Input
                        aria-label={t('purpose', 'Purpose')}
                        className="w-full"
                        defaultValue={option.id === 'org' ? t('purposeValue', 'Publish approved releases') : ''}
                      />
                    </Label>
                  </div>
                  <div className="space-y-2">
                    <Label className="flex flex-col items-stretch gap-2">
                      {t('sites', 'Allowed sites')}
                      <Input
                        className="w-full"
                        aria-label={t('sites', 'Allowed sites')}
                        defaultValue={option.id === 'org' ? 'https://registry.npmjs.org' : ''}
                      />
                    </Label>
                    <p className="text-sm text-po-dim">
                      {t('sitesHelp', 'Only these origins may receive this credential.')}
                    </p>
                  </div>
                  <Button variant="primary">{t('add', 'Add reference')}</Button>
                </SettingsCard>
              </TabsContent>
            ))}
          </Tabs>
        </section>
      </SettingsPage>
    </Frame>
  );
}

export default { title: 'Web/Profile/Credential picker', component: Target, tags: ['style-system', 'mockup', 'web'] };
export const Playground = { render: () => <Target /> };
export const OrgProfile = { render: () => <Target org /> };
export const Missing = { render: () => <Target missing /> };
export const PlaygroundVi = { render: () => <Target locale="vi" /> };
export const PlaygroundZh = { render: () => <Target locale="zh" /> };
