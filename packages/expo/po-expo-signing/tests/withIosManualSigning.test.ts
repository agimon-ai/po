import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { applyIosManualSigning } from '../src/withIosManualSigning';
import { PROJECT_PBXPROJ } from './fixtures/projectPbxproj';

interface BuildConfigurationEntry {
  name: string;
  buildSettings: Record<string, string>;
}

interface PbxProject {
  parseSync(): PbxProject;
  writeSync(): string;
  pbxXCBuildConfigurationSection(): Record<string, BuildConfigurationEntry | string>;
}

interface XcodeModule {
  project(filePath: string): PbxProject;
}

// The xcode parser is a dependency of @expo/config-plugins, reached through expo so no extra package is declared.
const expoRequire = createRequire(createRequire(import.meta.url).resolve('expo/package.json'));
const configPluginsRequire = createRequire(expoRequire.resolve('@expo/config-plugins/package.json'));
const xcode = configPluginsRequire('xcode') as XcodeModule;

const APP_RELEASE_ID = '13B07F951A680F5B00A75B9A';
const APP_DEBUG_ID = '13B07F941A680F5B00A75B9A';
const HELPER_RELEASE_ID = 'AA0000000000000000000004';
const PROJECT_RELEASE_ID = '83CBBA211A601CBA00E9B192';

const tempDirs: string[] = [];

function loadProject(contents = PROJECT_PBXPROJ): PbxProject {
  const dir = mkdtempSync(join(tmpdir(), 'po-expo-signing-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'project.pbxproj');
  writeFileSync(filePath, contents);
  return xcode.project(filePath).parseSync();
}

function settingsOf(project: PbxProject, id: string): Record<string, string> {
  const entry = project.pbxXCBuildConfigurationSection()[id];
  if (entry === undefined || typeof entry === 'string') throw new Error(`Missing build configuration ${id}.`);
  return entry.buildSettings;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('applyIosManualSigning', () => {
  it('sets manual signing on the application Release configuration only', () => {
    const project = loadProject();
    applyIosManualSigning(project, {
      PO_NATIVE_IOS_PROFILE: 'Po Ad Hoc',
      PO_NATIVE_IOS_CODE_SIGN_IDENTITY: 'Apple Distribution',
    });
    expect(settingsOf(project, APP_RELEASE_ID)).toMatchObject({
      CODE_SIGN_STYLE: 'Manual',
      PROVISIONING_PROFILE_SPECIFIER: '"Po Ad Hoc"',
      CODE_SIGN_IDENTITY: '"Apple Distribution"',
    });
    for (const id of [APP_DEBUG_ID, HELPER_RELEASE_ID, PROJECT_RELEASE_ID]) {
      expect(settingsOf(project, id)).not.toHaveProperty('CODE_SIGN_STYLE');
      expect(settingsOf(project, id)).not.toHaveProperty('PROVISIONING_PROFILE_SPECIFIER');
    }
    expect(project.writeSync()).toContain('PROVISIONING_PROFILE_SPECIFIER = "Po Ad Hoc";');
  });

  it('assigns a separate Release profile to the Expo widget extension', () => {
    const project = loadProject(
      PROJECT_PBXPROJ.replaceAll('Helper', 'ExpoWidgetsTarget').replace(
        'com.apple.product-type.framework',
        'com.apple.product-type.app-extension',
      ),
    );
    applyIosManualSigning(project, {
      PO_NATIVE_IOS_PROFILE: 'Po Ad Hoc',
      PO_NATIVE_IOS_WIDGET_PROFILE: 'Po Widget Ad Hoc',
    });
    expect(settingsOf(project, APP_RELEASE_ID).PROVISIONING_PROFILE_SPECIFIER).toBe('"Po Ad Hoc"');
    expect(settingsOf(project, HELPER_RELEASE_ID)).toMatchObject({
      CODE_SIGN_STYLE: 'Manual',
      PROVISIONING_PROFILE_SPECIFIER: '"Po Widget Ad Hoc"',
    });
    expect(settingsOf(project, 'AA0000000000000000000003')).not.toHaveProperty('CODE_SIGN_STYLE');
  });
  it('leaves CODE_SIGN_IDENTITY alone when no identity is given', () => {
    const project = loadProject();
    applyIosManualSigning(project, { PO_NATIVE_IOS_PROFILE: 'Po Ad Hoc' });
    expect(settingsOf(project, APP_RELEASE_ID)).not.toHaveProperty('CODE_SIGN_IDENTITY');
  });

  it('does nothing when PO_NATIVE_IOS_PROFILE is unset', () => {
    const project = loadProject();
    const before = project.writeSync();
    applyIosManualSigning(project, { PO_NATIVE_IOS_CODE_SIGN_IDENTITY: 'Apple Distribution' });
    expect(project.writeSync()).toBe(before);
  });

  it('rejects a profile name that would break pbxproj quoting', () => {
    const project = loadProject();
    expect(() => applyIosManualSigning(project, { PO_NATIVE_IOS_PROFILE: 'Po "Ad Hoc"' })).toThrow(
      /PO_NATIVE_IOS_PROFILE/u,
    );
  });
});
