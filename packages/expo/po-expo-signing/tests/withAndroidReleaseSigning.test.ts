import { describe, expect, it } from 'vitest';

import { applyAndroidReleaseSigning } from '../src/withAndroidReleaseSigning';
import { APP_BUILD_GRADLE } from './fixtures/appBuildGradle';

const SIGNING_ENV_NAMES = [
  'PO_NATIVE_ANDROID_KEYSTORE',
  'PO_NATIVE_ANDROID_KEYSTORE_PASSWORD',
  'PO_NATIVE_ANDROID_KEY_ALIAS',
  'PO_NATIVE_ANDROID_KEY_PASSWORD',
];

describe('applyAndroidReleaseSigning', () => {
  it('inserts the signing block before the top-level dependencies block', () => {
    const result = applyAndroidReleaseSigning(APP_BUILD_GRADLE);
    const blockEnd = result.indexOf('// @generated end po-expo-signing-android-release');
    expect(blockEnd).toBeGreaterThan(result.indexOf('buildTypes {'));
    expect(blockEnd).toBeLessThan(result.indexOf('dependencies {'));
    expect(result).toContain('buildTypes.release.signingConfig signingConfigs.poRelease');
  });

  it('reads every signing input from the environment only', () => {
    const result = applyAndroidReleaseSigning(APP_BUILD_GRADLE);
    for (const name of SIGNING_ENV_NAMES) expect(result).toContain(`System.getenv("${name}")`);
    expect(result).toContain('throw new GradleException');
  });

  it('keeps the template debug signing for release when the variables are unset', () => {
    const result = applyAndroidReleaseSigning(APP_BUILD_GRADLE);
    expect(result).toContain('if (poSigningInputs.any { it }) {');
    expect(result.match(/signingConfig signingConfigs\.debug/gu)).toHaveLength(2);
  });

  it('is idempotent across repeated prebuilds', () => {
    const once = applyAndroidReleaseSigning(APP_BUILD_GRADLE);
    expect(applyAndroidReleaseSigning(once)).toBe(once);
  });

  it('fails when the template has no top-level dependencies block', () => {
    expect(() => applyAndroidReleaseSigning('android {\n}\n')).toThrow(/Failed to match/u);
  });
});
