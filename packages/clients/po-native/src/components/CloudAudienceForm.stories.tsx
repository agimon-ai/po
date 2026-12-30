import { Sheet, SheetContent } from '@agimon-ai/po-native-components';

import { PhoneFrame } from '../screens/designFrame';
import { CloudAudienceForm } from './CloudAudienceForm';
export const meta = {
  title: 'Native/Components/CloudAudienceForm',
  component: CloudAudienceForm,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const CloudCreateAudiencePreview = {
  render: () => (
    <PhoneFrame scheme="light">
      <Sheet open onOpenChange={() => undefined}>
        <SheetContent snapPoints={['100%']} background="bg">
          <CloudAudienceForm
            create={async () => undefined}
            cloud={{
              key: 'launch',
              team: 'Acme Cloud',
              preview: async (choice) => ({
                workspaceId: 'launch',
                team: { name: 'Acme Cloud', memberCount: 12 },
                choice,
                profiles: [
                  { name: 'maya', displayName: 'Maya' },
                  { name: 'org:reviewer', displayName: 'Reviewer' },
                ],
                expectedAudience: choice === 'maya' ? 'private' : 'org',
                expectedProfile:
                  choice === null
                    ? null
                    : choice === 'maya'
                      ? { scope: 'member', id: 'maya' }
                      : { scope: 'org', id: 'reviewer', version: 3 },
              }),
            }}
          />
        </SheetContent>
      </Sheet>
    </PhoneFrame>
  ),
};
