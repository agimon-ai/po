import { type ConfigPlugin, withPlugins } from 'expo/config-plugins';

import { withAndroidReleaseSigning } from './withAndroidReleaseSigning';
import { type IosSigningEnv, withIosManualSigning } from './withIosManualSigning';

export { applyAndroidReleaseSigning, withAndroidReleaseSigning } from './withAndroidReleaseSigning';
export { applyIosManualSigning, type IosSigningEnv, withIosManualSigning } from './withIosManualSigning';

/** Applies env-driven ad hoc release signing for Android and iOS during expo prebuild. */
export const withPoSigning: ConfigPlugin<IosSigningEnv | void> = (config, signing) =>
  withPlugins(config, [withAndroidReleaseSigning, [withIosManualSigning, signing ?? {}]]);

export default withPoSigning;
