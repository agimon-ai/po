import { View } from 'react-native';

import { PhoneFrame } from '../screens/designFrame';
import { SocialSignInButton } from './SocialSignInButton';

const noop = () => undefined;
function Buttons({ dark = false }: { dark?: boolean }) {
  return (
    <PhoneFrame scheme={dark ? 'dark' : 'light'}>
      <View style={{ padding: 20, gap: 16 }}>
        <SocialSignInButton provider="Google" onPress={noop} />
        <SocialSignInButton provider="Microsoft" onPress={noop} />
        <SocialSignInButton provider="GitHub" onPress={noop} />
        <SocialSignInButton provider="Google" disabled onPress={noop} />
      </View>
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Buttons /> };
export const Dark = { render: () => <Buttons dark /> };
export const socialSignInButtonMeta = {
  title: 'Native/Components/Social sign-in button',
  tags: ['style-system', 'mockup', 'native'],
};
export default socialSignInButtonMeta;
