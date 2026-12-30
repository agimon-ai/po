import { expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-native-components', () => ({ Button: 'button' }));
import { SocialSignInButton } from '../src/components/SocialSignInButton';

it.each(['Google', 'Microsoft', 'GitHub'] as const)('labels %s visibly and accessibly', (provider) => {
  const onPress = vi.fn();
  const button = SocialSignInButton({ provider, onPress });
  expect(button.props.children).toBe(`Continue with ${provider}`);
  expect(button.props.accessibilityLabel).toBe(button.props.children);
  expect(button.props.accessibilityRole).toBe('button');
  button.props.onPress();
  expect(onPress).toHaveBeenCalledOnce();
});
it('exposes the disabled state to the native button and accessibility', () => {
  const button = SocialSignInButton({ provider: 'Google', disabled: true, onPress: vi.fn() });
  expect(button.props.disabled).toBe(true);
  expect(button.props.accessibilityState).toEqual({ disabled: true });
  expect(button.props.variant).toBe('outline');
});
