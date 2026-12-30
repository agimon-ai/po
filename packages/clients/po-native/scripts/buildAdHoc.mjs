// Local release builds: `node scripts/buildAdHoc.mjs ios|android [adhoc|testflight]`.
// Signing inputs come only from the environment. Commands use spawnSync argument arrays, with redacted
// logs and checksummed artifacts under .build/adhoc/ or .build/testflight/. Nothing is uploaded.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { NATIVE_HOST_API_VERSION } from '@agimon-ai/po-core/native';

const { getConfig } = createRequire(import.meta.url)('expo/config');
const APP_ROOT = process.cwd();
const GEMS_DIR = path.join(APP_ROOT, '.build', 'gems');
const SUMS_FILE = 'SHA256SUMS';
const ARTIFACT_NAMES = { ios: 'po-native.ipa', android: 'po-native.apk' };
const IOS_REQUIRED_ENV = ['APPLE_TEAM_ID', 'PO_NATIVE_IOS_PROFILE', 'PO_NATIVE_IOS_WIDGET_PROFILE'];
const IOS_WIDGET_TARGET = 'ExpoWidgetsTarget';
const ANDROID_REQUIRED_ENV = [
  'PO_NATIVE_ANDROID_KEYSTORE',
  'PO_NATIVE_ANDROID_KEYSTORE_PASSWORD',
  'PO_NATIVE_ANDROID_KEY_ALIAS',
  'PO_NATIVE_ANDROID_KEY_PASSWORD',
];
const SECRET_ENV_NAMES = [
  'APPLE_TEAM_ID',
  'PO_NATIVE_ANDROID_KEYSTORE_PASSWORD',
  'PO_NATIVE_ANDROID_KEY_ALIAS',
  'PO_NATIVE_ANDROID_KEY_PASSWORD',
];
const REQUIRED_JDK_MAJOR = '17';
const MAX_OUTPUT_BYTES = 1024 ** 3;
const FAILURE_TAIL_LINES = 80;

function redactSecrets(value, env = process.env) {
  let redacted = String(value);
  for (const name of SECRET_ENV_NAMES) {
    const secret = env[name];
    if (typeof secret === 'string' && secret.length > 0) redacted = redacted.split(secret).join('[redacted]');
  }
  return redacted;
}

function requireEnv(names) {
  const missing = names.filter((name) => (process.env[name] ?? '').trim() === '');
  if (missing.length > 0) throw new Error(`Missing required environment variables: ${missing.join(', ')}.`);
}

function runStep(logDir, step, file, args, options = {}) {
  const env = options.env ?? process.env;
  console.log(`> ${redactSecrets([file, ...args].join(' '), env)}`);
  const result = spawnSync(file, args, {
    cwd: options.cwd ?? APP_ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = redactSecrets(`${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim(), env);
  const logFile = path.join(logDir, `${step}.log`);
  writeFileSync(logFile, `${output}\n`, { mode: 0o600 });
  if (result.error || result.status !== 0) {
    const tail = output.split('\n').slice(-FAILURE_TAIL_LINES).join('\n');
    const reason = result.error ? redactSecrets(result.error.message, env) : `status ${String(result.status)}`;
    throw new Error(`${step} failed (${reason}). Full log: ${logFile}\n${tail}`);
  }
  return { stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function prebuild(logDir, platform, env) {
  // --clean regenerates the native folder so the signing plugin sees the current environment.
  runStep(
    logDir,
    `prebuild-${platform}`,
    'pnpm',
    ['exec', 'expo', 'prebuild', '--clean', '--no-install', '--platform', platform],
    {
      env: { ...env, EXPO_NO_GIT_STATUS: '1' },
    },
  );
}

function xmlEscape(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function exportOptionsPlist({ teamId, bundleId, profile, widgetProfile, identity, method = 'release-testing' }) {
  const certificate = identity ? `\n  <key>signingCertificate</key>\n  <string>${xmlEscape(identity)}</string>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>${xmlEscape(method)}</string>
  <key>destination</key>
  <string>export</string>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
  <key>signingStyle</key>
  <string>manual</string>
  <key>teamID</key>
  <string>${xmlEscape(teamId)}</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>${xmlEscape(bundleId)}</key>
    <string>${xmlEscape(profile)}</string>
    <key>${xmlEscape(`${bundleId}.${IOS_WIDGET_TARGET}`)}</key>
    <string>${xmlEscape(widgetProfile)}</string>
  </dict>${certificate}
</dict>
</plist>
`;
}

export function readNativeReleaseVersions(hostApiVersion = NATIVE_HOST_API_VERSION) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(hostApiVersion)) {
    throw new Error('Invalid NATIVE_HOST_API_VERSION: ' + hostApiVersion);
  }
  const { exp } = getConfig(APP_ROOT);
  const widget = exp.plugins?.find((plugin) => Array.isArray(plugin) && plugin[0] === 'expo-widgets');
  const marketingVersion = exp.version;
  const iosBuildNumber = (process.env.PO_NATIVE_IOS_BUILD_NUMBER ?? '').trim() || '(unset)';
  return {
    hostApiVersion,
    marketingVersion,
    iosBuildNumber,
    bundleId: exp.ios?.bundleIdentifier,
    appGroup: widget?.[1]?.groupIdentifier,
  };
}

export function buildIos(logDir, workDir, distribution = 'adhoc') {
  if (process.platform !== 'darwin') throw new Error('The iOS build needs macOS with Xcode.');
  requireEnv(IOS_REQUIRED_ENV);
  const versions = readNativeReleaseVersions();
  console.log(
    `Native release versions: marketing=${versions.marketingVersion} iosBuildNumber=${versions.iosBuildNumber} NATIVE_HOST_API_VERSION=${versions.hostApiVersion}`,
  );
  const testflight = distribution === 'testflight';
  const teamId = process.env.APPLE_TEAM_ID.trim();
  const profile = process.env.PO_NATIVE_IOS_PROFILE.trim();
  const widgetProfile = process.env.PO_NATIVE_IOS_WIDGET_PROFILE.trim();
  const identity =
    (process.env.PO_NATIVE_IOS_CODE_SIGN_IDENTITY ?? '').trim() || (testflight ? 'Apple Distribution' : '');
  const env = {
    ...process.env,
    ...(testflight ? { PO_NATIVE_APNS_ENVIRONMENT: 'production', PO_NATIVE_IOS_CODE_SIGN_IDENTITY: identity } : {}),
  };
  const podBinary = path.join(GEMS_DIR, 'bin', 'pod');
  if (!existsSync(podBinary)) throw new Error(`CocoaPods is missing at ${podBinary}. Run pnpm run ios:setup first.`);

  runStep(logDir, 'fetch-tailcat', process.execPath, [path.join(import.meta.dirname, 'fetchTailcat.mjs')], { env });
  prebuild(logDir, 'ios', env);
  const iosDir = path.join(APP_ROOT, 'ios');
  runStep(logDir, 'pod-install', podBinary, ['install'], {
    cwd: iosDir,
    env: {
      ...env,
      GEM_HOME: GEMS_DIR,
      GEM_PATH: GEMS_DIR,
      PATH: `${path.join(GEMS_DIR, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
    },
  });

  const workspaces = readdirSync(iosDir).filter((name) => name.endsWith('.xcworkspace'));
  if (workspaces.length !== 1)
    throw new Error(`Expected one Xcode workspace in ${iosDir}, found ${workspaces.length}.`);
  const workspace = path.join(iosDir, workspaces[0]);
  const scheme = path.basename(workspaces[0], '.xcworkspace');
  const archivePath = path.join(workDir, `${scheme}.xcarchive`);
  runStep(
    logDir,
    'xcodebuild-archive',
    'xcodebuild',
    [
      'archive',
      '-workspace',
      workspace,
      '-scheme',
      scheme,
      '-configuration',
      'Release',
      '-destination',
      'generic/platform=iOS',
      '-archivePath',
      archivePath,
      `DEVELOPMENT_TEAM=${teamId}`,
    ],
    { env },
  );

  const bundleId = runStep(logDir, 'read-bundle-id', '/usr/libexec/PlistBuddy', [
    '-c',
    'Print :ApplicationProperties:CFBundleIdentifier',
    path.join(archivePath, 'Info.plist'),
  ]).stdout.trim();
  if (bundleId === '') throw new Error('The archive has no CFBundleIdentifier.');

  const exportDir = path.join(workDir, 'export');
  const plistDir = mkdtempSync(path.join(tmpdir(), 'po-native-adhoc-'));
  try {
    const plistPath = path.join(plistDir, 'ExportOptions.plist');
    if (testflight) {
      if (bundleId !== versions.bundleId)
        throw new Error('TestFlight bundle identifier does not match the app config.');
      const buildNumber = runStep(logDir, 'read-build-number', '/usr/libexec/PlistBuddy', [
        '-c',
        'Print :ApplicationProperties:CFBundleVersion',
        path.join(archivePath, 'Info.plist'),
      ]).stdout.trim();
      if (buildNumber !== process.env.PO_NATIVE_IOS_BUILD_NUMBER.trim())
        throw new Error('The archive build number does not match PO_NATIVE_IOS_BUILD_NUMBER.');
    }
    const applications = path.join(archivePath, 'Products', 'Applications');
    const apps = readdirSync(applications).filter((name) => name.endsWith('.app'));
    if (apps.length !== 1) throw new Error('Expected one archived iOS app.');
    const appPath = path.join(applications, apps[0]);
    const widgetPath = path.join(appPath, 'PlugIns', `${IOS_WIDGET_TARGET}.appex`);
    if (!existsSync(widgetPath)) throw new Error('The archive is missing the Live Activity extension.');
    const widgetId = runStep(logDir, 'read-widget-bundle-id', '/usr/libexec/PlistBuddy', [
      '-c',
      'Print :CFBundleIdentifier',
      path.join(widgetPath, 'Info.plist'),
    ]).stdout.trim();
    if (widgetId !== `${bundleId}.${IOS_WIDGET_TARGET}`) {
      throw new Error('The archived Live Activity extension has the wrong bundle identifier.');
    }
    runStep(logDir, 'verify-widget-signature', 'codesign', ['--verify', '--strict', widgetPath]);
    for (const [target, targetPath] of [
      ['app', appPath],
      ['widget', widgetPath],
    ]) {
      const entitlements = runStep(logDir, `read-${target}-entitlements`, 'codesign', [
        '--display',
        '--entitlements',
        '-',
        '--xml',
        targetPath,
      ]).stdout;
      const entitlementsPath = path.join(plistDir, `${target}-entitlements.plist`);
      writeFileSync(entitlementsPath, entitlements, { mode: 0o600 });
      const groups = runStep(logDir, `read-${target}-app-groups`, '/usr/libexec/PlistBuddy', [
        '-c',
        'Print :com.apple.security.application-groups',
        entitlementsPath,
      ])
        .stdout.split('\n')
        .map((value) => value.trim());
      if (!groups.includes(versions.appGroup))
        throw new Error(`The signed ${target} must include ${versions.appGroup}.`);
      if (testflight && target === 'app') {
        const apns = runStep(logDir, 'read-signed-apns-environment', '/usr/libexec/PlistBuddy', [
          '-c',
          'Print :aps-environment',
          entitlementsPath,
        ]).stdout.trim();
        if (apns !== 'production') throw new Error('TestFlight requires a signed production APNs entitlement.');
      }
    }
    writeFileSync(
      plistPath,
      exportOptionsPlist({
        teamId,
        bundleId,
        profile,
        widgetProfile,
        identity,
        method: testflight ? 'app-store-connect' : 'release-testing',
      }),
      { mode: 0o600 },
    );
    runStep(
      logDir,
      'xcodebuild-export',
      'xcodebuild',
      ['-exportArchive', '-archivePath', archivePath, '-exportPath', exportDir, '-exportOptionsPlist', plistPath],
      { env },
    );
  } finally {
    rmSync(plistDir, { recursive: true, force: true });
  }
  const ipas = readdirSync(exportDir).filter((name) => name.endsWith('.ipa'));
  if (ipas.length !== 1) throw new Error(`Expected one .ipa in ${exportDir}, found ${ipas.length}.`);
  return path.join(exportDir, ipas[0]);
}

function resolveJdk17(logDir) {
  let javaHome = (process.env.JAVA_HOME ?? '').trim();
  if (javaHome === '' && process.platform === 'darwin') {
    javaHome = runStep(logDir, 'java-home', '/usr/libexec/java_home', ['-v', REQUIRED_JDK_MAJOR]).stdout.trim();
  }
  if (javaHome === '') throw new Error(`Set JAVA_HOME to a JDK ${REQUIRED_JDK_MAJOR} installation.`);
  const { stdout, stderr } = runStep(logDir, 'java-version', path.join(javaHome, 'bin', 'java'), ['-version']);
  if (!new RegExp(`version "${REQUIRED_JDK_MAJOR}[."]`, 'u').test(`${stdout}\n${stderr}`)) {
    throw new Error(`JAVA_HOME (${javaHome}) is not JDK ${REQUIRED_JDK_MAJOR}.`);
  }
  return javaHome;
}

function buildAndroid(logDir) {
  // Gradle resolves a relative keystore against android/app, so pass an absolute path.
  const keystore = path.resolve(process.env.PO_NATIVE_ANDROID_KEYSTORE.trim());
  if (!existsSync(keystore)) throw new Error(`PO_NATIVE_ANDROID_KEYSTORE does not exist: ${keystore}`);
  const javaHome = resolveJdk17(logDir);
  const env = {
    ...process.env,
    PO_NATIVE_ANDROID_KEYSTORE: keystore,
    JAVA_HOME: javaHome,
    PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
  };

  prebuild(logDir, 'android', env);
  const androidDir = path.join(APP_ROOT, 'android');
  runStep(logDir, 'gradle-assemble-release', path.join(androidDir, 'gradlew'), ['assembleRelease', '--no-daemon'], {
    cwd: androidDir,
    env,
  });
  const apk = path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  if (!existsSync(apk)) throw new Error(`Gradle finished without ${apk}.`);
  return apk;
}

function writeChecksums(outputDir) {
  const artifacts = Object.values(ARTIFACT_NAMES)
    .filter((name) => existsSync(path.join(outputDir, name)))
    .sort();
  const lines = artifacts.map((name) => {
    const digest = createHash('sha256')
      .update(readFileSync(path.join(outputDir, name)))
      .digest('hex');
    return `${digest}  ${name}\n`;
  });
  writeFileSync(path.join(outputDir, SUMS_FILE), lines.join(''));
}

export function main(platform, distribution = 'adhoc') {
  if (
    !Object.hasOwn(ARTIFACT_NAMES, platform) ||
    !['adhoc', 'testflight'].includes(distribution) ||
    (distribution === 'testflight' && platform !== 'ios')
  )
    throw new Error('Usage: node scripts/buildAdHoc.mjs ios|android [adhoc|testflight]');
  // Fail closed before touching earlier outputs.
  requireEnv(platform === 'ios' ? IOS_REQUIRED_ENV : ANDROID_REQUIRED_ENV);
  if (distribution === 'testflight') {
    // ponytail: build numbers are caller-owned; add App Store Connect lookup only with automated uploads.
    requireEnv(['PO_NATIVE_IOS_BUILD_NUMBER']);
    if (!/^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/u.test(process.env.PO_NATIVE_IOS_BUILD_NUMBER.trim()))
      throw new Error('PO_NATIVE_IOS_BUILD_NUMBER must be a valid CFBundleVersion (for example 42).');
    if (process.env.PO_NATIVE_APNS_ENVIRONMENT !== undefined && process.env.PO_NATIVE_APNS_ENVIRONMENT !== 'production')
      throw new Error('TestFlight requires PO_NATIVE_APNS_ENVIRONMENT=production (or unset).');
  }
  const versions = readNativeReleaseVersions();
  if (platform !== 'ios') {
    console.log(
      `Native release versions: marketing=${versions.marketingVersion} NATIVE_HOST_API_VERSION=${versions.hostApiVersion}`,
    );
  }
  const outputDir = path.join(APP_ROOT, '.build', distribution);
  const workDir = path.join(outputDir, 'work', platform);
  const logDir = path.join(outputDir, 'logs', platform);
  const artifact = path.join(outputDir, ARTIFACT_NAMES[platform]);
  rmSync(workDir, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const built = platform === 'ios' ? buildIos(logDir, workDir, distribution) : buildAndroid(logDir);
  copyFileSync(built, artifact);
  writeChecksums(outputDir);
  console.log(`Wrote ${artifact} and ${path.join(outputDir, SUMS_FILE)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(redactSecrets(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
