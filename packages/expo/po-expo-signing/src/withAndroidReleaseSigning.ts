import { CodeGenerator, type ConfigPlugin, withAppBuildGradle } from 'expo/config-plugins';

const GENERATED_TAG = 'po-expo-signing-android-release';

// Gradle reads the keystore inputs at build time, so no secret is ever written into the generated project.
// Release keeps the template's debug signing unless all four variables are set, and a partial set fails the build.
const RELEASE_SIGNING_GRADLE = `def poKeystore = System.getenv("PO_NATIVE_ANDROID_KEYSTORE")
def poKeystorePassword = System.getenv("PO_NATIVE_ANDROID_KEYSTORE_PASSWORD")
def poKeyAlias = System.getenv("PO_NATIVE_ANDROID_KEY_ALIAS")
def poKeyPassword = System.getenv("PO_NATIVE_ANDROID_KEY_PASSWORD")
def poSigningInputs = [poKeystore, poKeystorePassword, poKeyAlias, poKeyPassword]
if (poSigningInputs.any { it }) {
    if (!poSigningInputs.every { it }) {
        throw new GradleException("Po release signing needs PO_NATIVE_ANDROID_KEYSTORE, PO_NATIVE_ANDROID_KEYSTORE_PASSWORD, PO_NATIVE_ANDROID_KEY_ALIAS and PO_NATIVE_ANDROID_KEY_PASSWORD together.")
    }
    android {
        signingConfigs {
            poRelease {
                storeFile file(poKeystore)
                storePassword poKeystorePassword
                keyAlias poKeyAlias
                keyPassword poKeyPassword
            }
        }
        buildTypes.release.signingConfig signingConfigs.poRelease
    }
}`;

/** Inserts the env-driven release signing block before the top-level dependencies block of app/build.gradle. */
export function applyAndroidReleaseSigning(buildGradle: string): string {
  return CodeGenerator.mergeContents({
    src: buildGradle,
    newSrc: RELEASE_SIGNING_GRADLE,
    tag: GENERATED_TAG,
    anchor: /^dependencies\s*\{/,
    offset: 0,
    comment: '//',
  }).contents;
}

export const withAndroidReleaseSigning: ConfigPlugin = (config) =>
  withAppBuildGradle(config, (gradleConfig) => {
    if (gradleConfig.modResults.language !== 'groovy') {
      throw new Error(
        `po-expo-signing supports only a Groovy app/build.gradle, received ${String(gradleConfig.modResults.language)}.`,
      );
    }
    gradleConfig.modResults.contents = applyAndroidReleaseSigning(gradleConfig.modResults.contents);
    return gradleConfig;
  });
