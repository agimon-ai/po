import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const commands = vi.hoisted(() => ({
  spawn: vi.fn(),
  bundleId: 'ai.po.app',
  buildNumber: '42',
  apns: 'production',
  widgetId: 'ai.po.app.ExpoWidgetsTarget',
  widgetGroup: 'group.ai.po.app',
  exportedPlist: '',
  plistPath: '',
}));
vi.mock('node:child_process', () => ({ spawnSync: commands.spawn }));
// Exercise command construction on every test host, without Xcode, signing or subprocess execution.
vi.mock('node:process', () => ({
  default: { cwd: process.cwd, env: process.env, platform: 'darwin', argv: [], execPath: 'node' },
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  existsSync: () => true,
  readdirSync: (directory: string) =>
    directory.endsWith('Applications') ? ['Po.app'] : directory.endsWith('export') ? ['Po.ipa'] : ['Po.xcworkspace'],
}));

const scriptUrl = new URL('../scripts/buildAdHoc.mjs', import.meta.url).href;
const build = (await import(scriptUrl)) as {
  buildIos(logDir: string, workDir: string, distribution?: string): string;
  main(platform: string, distribution?: string): void;
  readNativeReleaseVersions(hostApiVersion?: string): {
    hostApiVersion: string;
    marketingVersion: string;
    iosBuildNumber: string;
  };
};
let directory: string;
let logs: string;
let work: string;

beforeEach(() => {
  commands.spawn.mockReset();
  Object.assign(commands, {
    bundleId: 'ai.po.app',
    buildNumber: '42',
    apns: 'production',
    widgetId: 'ai.po.app.ExpoWidgetsTarget',
    widgetGroup: 'group.ai.po.app',
    exportedPlist: '',
    plistPath: '',
  });
  vi.stubEnv('APPLE_TEAM_ID', 'TESTTEAM01');
  vi.stubEnv('PO_NATIVE_IOS_PROFILE', 'Po App Store Connect');
  vi.stubEnv('PO_NATIVE_IOS_WIDGET_PROFILE', 'Po Widget App Store Connect');
  vi.stubEnv('PO_NATIVE_IOS_BUILD_NUMBER', '42');
  vi.stubEnv('PO_NATIVE_IOS_CODE_SIGN_IDENTITY', undefined);
  vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', undefined);
  directory = mkdtempSync(path.join(tmpdir(), 'po-native-build-test-'));
  logs = path.join(directory, 'logs');
  work = path.join(directory, 'work');
  mkdirSync(logs);
  mkdirSync(work);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  commands.spawn.mockImplementation((file: string, args: string[]) => {
    let stdout = '';
    if (file.endsWith('PlistBuddy')) {
      if (args[1] === 'Print :ApplicationProperties:CFBundleIdentifier') stdout = commands.bundleId;
      if (args[1] === 'Print :CFBundleIdentifier') stdout = commands.widgetId;
      if (args[1].includes('CFBundleVersion')) stdout = commands.buildNumber;
      if (args[1].includes('aps-environment')) stdout = commands.apns;
      if (args[1].includes('application-groups')) {
        stdout = `Array {\n    ${args[2].endsWith('widget-entitlements.plist') ? commands.widgetGroup : 'group.ai.po.app'}\n}`;
      }
    }
    if (file === 'codesign')
      stdout = '<plist><dict><key>aps-environment</key><string>production</string></dict></plist>';
    if (file === 'xcodebuild' && args.includes('-exportArchive')) {
      commands.plistPath = args[args.indexOf('-exportOptionsPlist') + 1];
      commands.exportedPlist = readFileSync(commands.plistPath, 'utf8');
    }
    return { status: 0, stdout, stderr: '' };
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('local TestFlight export', () => {
  it('archives production ai.po.app and exports app-store-connect without uploading', () => {
    expect(build.buildIos(logs, work, 'testflight')).toBe(path.join(work, 'export', 'Po.ipa'));
    expect(commands.exportedPlist).toContain('<string>app-store-connect</string>');
    expect(commands.exportedPlist).toContain('<key>destination</key>\n  <string>export</string>');
    expect(commands.exportedPlist).toContain('<key>manageAppVersionAndBuildNumber</key>\n  <false/>');
    expect(commands.exportedPlist).toContain('<key>ai.po.app</key>');
    expect(commands.exportedPlist).toContain(
      '<key>ai.po.app.ExpoWidgetsTarget</key>\n    <string>Po Widget App Store Connect</string>',
    );
    expect(commands.exportedPlist).toContain('<string>Apple Distribution</string>');
    expect(() => readFileSync(commands.plistPath)).toThrow();
    const prebuild = commands.spawn.mock.calls.find(([, args]) => args.includes('prebuild'));
    expect(prebuild?.[2].env).toMatchObject({
      PO_NATIVE_APNS_ENVIRONMENT: 'production',
      PO_NATIVE_IOS_CODE_SIGN_IDENTITY: 'Apple Distribution',
      PO_NATIVE_IOS_BUILD_NUMBER: '42',
    });
    expect(commands.spawn).toHaveBeenCalledWith(
      'codesign',
      [
        '--display',
        '--entitlements',
        '-',
        '--xml',
        path.join(work, 'Po.xcarchive', 'Products', 'Applications', 'Po.app'),
      ],
      expect.any(Object),
    );
    expect(
      commands.spawn.mock.calls.some(([file, args]) =>
        [path.basename(file), ...args].some((arg) =>
          ['upload', '-upload-app', 'iTMSTransporter', 'altool'].includes(arg),
        ),
      ),
    ).toBe(false);
  });

  it('preserves the existing ad hoc export method', () => {
    build.buildIos(logs, work);
    expect(commands.exportedPlist).toContain('<string>release-testing</string>');
    expect(commands.spawn).toHaveBeenCalledWith(
      'codesign',
      [
        '--verify',
        '--strict',
        path.join(work, 'Po.xcarchive', 'Products', 'Applications', 'Po.app', 'PlugIns', 'ExpoWidgetsTarget.appex'),
      ],
      expect.any(Object),
    );
  });

  it('requires an extension profile before running iOS build commands', () => {
    vi.stubEnv('PO_NATIVE_IOS_WIDGET_PROFILE', undefined);
    expect(() => build.buildIos(logs, work)).toThrow(/PO_NATIVE_IOS_WIDGET_PROFILE/u);
    expect(commands.spawn).not.toHaveBeenCalled();
  });

  it.each(['bundleId', 'buildNumber', 'apns', 'widgetId', 'widgetGroup'] as const)(
    'refuses an archive with a mismatched %s before export',
    (field) => {
      commands[field] = 'wrong';
      expect(() => build.buildIos(logs, work, 'testflight')).toThrow();
      expect(commands.exportedPlist).toBe('');
    },
  );

  it.each(['', '0', '1.234', '10000', 'latest'])(
    'rejects invalid build number %s before running commands',
    (number) => {
      vi.stubEnv('PO_NATIVE_IOS_BUILD_NUMBER', number);
      expect(() => build.main('ios', 'testflight')).toThrow(/PO_NATIVE_IOS_BUILD_NUMBER/u);
      expect(commands.spawn).not.toHaveBeenCalled();
    },
  );

  it('rejects sandbox configuration and non-iOS TestFlight before running commands', () => {
    vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', 'development');
    expect(() => build.main('ios', 'testflight')).toThrow(/production/u);
    expect(() => build.main('android', 'testflight')).toThrow(/Usage/u);
    expect(commands.spawn).not.toHaveBeenCalled();
  });

  it('passes the explicit build number into Expo configuration', async () => {
    vi.resetModules();
    vi.stubEnv('PO_NATIVE_APNS_ENVIRONMENT', 'production');
    // Production builds must name their identity home explicitly.
    vi.stubEnv('PO_NATIVE_IDENTITY_ISSUER', 'https://identity.example.com');
    const { default: config } = await import('../app.config');
    expect(config.ios).toMatchObject({ bundleIdentifier: 'ai.po.app', buildNumber: '42' });
    expect(config.android?.package).toBe('ai.agimon.po');
    expect(config.plugins).toContainEqual([
      'expo-notifications',
      { mode: 'production', defaultChannel: 'po-notifications' },
    ]);
  });

  it('logs NATIVE_HOST_API_VERSION alongside marketing version and build number, and rejects invalid versions', () => {
    const logSpy = vi.mocked(console.log);
    build.buildIos(logs, work, 'testflight');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringMatching(/marketing=0\.0\.1 iosBuildNumber=42 NATIVE_HOST_API_VERSION=\d+\.\d+\.\d+/u),
    );

    expect(() => build.readNativeReleaseVersions('bad')).toThrow(/NATIVE_HOST_API_VERSION/u);
  });
});
