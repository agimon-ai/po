import { CtaCard } from '@agimon-ai/po-native-components';

import { PhoneFrame } from '../screens/designFrame';

export const meta = { title: 'Native/Session/ForegroundNotice', tags: ['style-system', 'native', 'mockup'] };
export default meta;

function preview(scheme: 'light' | 'dark') {
  return (
    <PhoneFrame scheme={scheme} height={240}>
      <CtaCard
        title="Po Cloud · Input needed"
        description="Which workspace should I use for the report?"
        action="Review question"
        onAction={() => undefined}
      />
    </PhoneFrame>
  );
}

export const Light = { render: () => preview('light') };
export const Dark = { render: () => preview('dark') };
