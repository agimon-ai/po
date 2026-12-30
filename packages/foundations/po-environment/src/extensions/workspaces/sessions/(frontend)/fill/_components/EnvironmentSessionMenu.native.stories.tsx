import { PoNativeProvider, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { View } from 'react-native';

import type { EnvironmentSessionView } from '../../../../../../types/environmentSettings';
import type { SwitchProps } from '../../_lib/useEnvironmentSwitch';
import { EnvironmentOptions } from './EnvironmentSessionMenu.native';

const production = { id: 'prod', key: 'production', label: 'Production' };
const development = { id: 'dev', key: 'development', label: 'Development' };
const profiles = [{ id: 'default', key: 'default', label: 'Default' }, development, production];
const longProfiles = [
  { id: 'long-dev', key: 'long-dev', label: 'Môi trường phát triển khu vực châu Á Thái Bình Dương' },
  { id: 'long-prod', key: 'long-prod', label: 'Sản xuất chính thức có kiểm soát truy cập nghiêm ngặt' },
];
const attemptBase = {
  request: { sessionId: 'preview', requestId: 'preview-req', profileId: production.id, expectedGeneration: 1 },
  previous: null,
};
function Preview({
  manual = false,
  attempt,
  pending,
  longLabels = false,
}: {
  manual?: boolean;
  attempt?: SwitchProps['attempt'];
  pending?: boolean;
  longLabels?: boolean;
}) {
  const list = longLabels ? longProfiles : profiles;
  const fallback = longLabels ? longProfiles[0] : production;
  const [view, setView] = useState<EnvironmentSessionView>({
    active: manual ? (longLabels ? longProfiles[1] : development) : fallback,
    default: fallback,
    profiles: list,
    generation: 1,
    source: manual ? 'session' : 'default',
    ...(pending ? { pending: true } : {}),
  });
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>
        <Sheet open>
          <SheetContent>
            <EnvironmentOptions
              key={view.generation}
              view={view}
              attempt={attempt}
              sessionId="preview"
              onCheck={() => undefined}
              onManage={() => undefined}
              preview={async () => [{ name: 'GitHub', change: 'different', inherited: false }]}
              onPick={(id, generation) =>
                setView({
                  ...view,
                  active: profiles.find((p) => p.id === id) ?? production,
                  source: id === null ? 'default' : 'session',
                  generation: generation + 1,
                })
              }
            />
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}
const meta = {
  title: 'Environment/EnvironmentSessionMenu',
  component: EnvironmentOptions,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;
export const FollowHost = { render: () => <Preview /> };
export const Manual = { render: () => <Preview manual /> };
export const Switching = {
  render: () => <Preview attempt={{ ...attemptBase, phase: 'sending' }} />,
};
export const CheckingStatus = {
  render: () => <Preview pending attempt={{ ...attemptBase, phase: 'unknown' }} />,
};
export const LongLabels = { render: () => <Preview longLabels /> };
export const ConfirmedWaitingForSnapshot = {
  render: () => <Preview attempt={{ ...attemptBase, phase: 'done', generation: 2 }} />,
};
