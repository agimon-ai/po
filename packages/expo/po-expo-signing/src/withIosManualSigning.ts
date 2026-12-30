import { type ConfigPlugin, IOSConfig, withXcodeProject } from 'expo/config-plugins';

const RELEASE_CONFIGURATION = 'Release';

export interface IosSigningEnv {
  PO_NATIVE_IOS_PROFILE?: string;
  PO_NATIVE_IOS_WIDGET_PROFILE?: string;
  PO_NATIVE_IOS_CODE_SIGN_IDENTITY?: string;
}

type XcodeProject = Parameters<typeof IOSConfig.Target.findFirstNativeTarget>[0];

const WIDGET_PROFILE_KEY = 'PO_NATIVE_IOS_WIDGET_PROFILE';

function quoteBuildSetting(name: string, value: string): string {
  if (/["\\\r\n]/u.test(value)) throw new Error(`${name} must not contain quotes, backslashes or line breaks.`);
  return `"${value}"`;
}

/** Applies supplied profiles to the application and Expo widget extension Release configurations only. */
export function applyIosManualSigning(project: XcodeProject, env: IosSigningEnv): XcodeProject {
  const identity = env.PO_NATIVE_IOS_CODE_SIGN_IDENTITY?.trim();
  for (const key of ['PO_NATIVE_IOS_PROFILE', WIDGET_PROFILE_KEY] as const) {
    const profile = env[key]?.trim();
    if (!profile) continue;
    const [, target] =
      key === 'PO_NATIVE_IOS_PROFILE'
        ? IOSConfig.Target.findFirstNativeTarget(project)
        : IOSConfig.Target.findNativeTargetByName(project, 'ExpoWidgetsTarget');
    if (key === WIDGET_PROFILE_KEY && !IOSConfig.Target.isTargetOfType(target, IOSConfig.Target.TargetType.EXTENSION)) {
      throw new Error('ExpoWidgetsTarget is not an app extension.');
    }
    const [, configuration] = IOSConfig.XcodeUtils.getBuildConfigurationForListIdAndName(project, {
      configurationListId: target.buildConfigurationList,
      buildConfiguration: RELEASE_CONFIGURATION,
    });
    const settings = configuration.buildSettings;
    settings.CODE_SIGN_STYLE = 'Manual';
    settings.PROVISIONING_PROFILE_SPECIFIER = quoteBuildSetting(key, profile);
    if (identity) settings.CODE_SIGN_IDENTITY = quoteBuildSetting('PO_NATIVE_IOS_CODE_SIGN_IDENTITY', identity);
  }
  return project;
}

export const withIosManualSigning: ConfigPlugin<IosSigningEnv | void> = (config, signing) =>
  withXcodeProject(config, (xcodeConfig) => {
    xcodeConfig.modResults = applyIosManualSigning(xcodeConfig.modResults, signing ?? {});
    return xcodeConfig;
  });
