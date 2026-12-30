import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const scriptUrl = new URL('../scripts/checkNativeHostApiVersion.mjs', import.meta.url).href;
const checker = (await import(scriptUrl)) as {
  checkBundle(source: string, name: string, allowed: Set<string>): void;
  NATIVE_HOST_CONSTANTS_PATH: string;
  evaluateNativeHostApiVersion(input: {
    changedFiles: readonly string[];
    baseSource: string | null;
    headSource: string;
  }): {
    ok: boolean;
    baseVersion?: string;
    headVersion?: string;
    guardedFiles?: string[];
    errors: string[];
    warnings: string[];
  };
  runCli(argv?: string[], cwd?: string): number;
};

function makeSource(version: string, modules = ['react', '@agimon-ai/po-core/native'], unistyles = ['View', 'Text']) {
  return [
    `export const NATIVE_HOST_API_VERSION = '${version}';`,
    `export const NATIVE_HOST_MODULES = [${modules.map((m) => `'${m}'`).join(', ')}] as const;`,
    `export const NATIVE_UNISTYLES_COMPONENTS = [${unistyles.map((u) => `'${u}'`).join(', ')}] as const;`,
  ].join('\n');
}

describe('checkNativeHostApiVersion', () => {
  it('passes when no guarded native host files changed', () => {
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: ['packages/clients/po-native/src/app/App.tsx'],
      baseSource: makeSource('1.0.0'),
      headSource: makeSource('1.0.0'),
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it.each([
    'packages/clients/po-native/modules/po-device-key/ios/PoDeviceKeyModule.swift',
    'packages/clients/po-native/src/services/hostModules/index.ts',
    'packages/core/po-core/src/constants/nativeHost.ts',
  ])('fails when guarded file %s changes without bumping NATIVE_HOST_API_VERSION', (file) => {
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: [file],
      baseSource: makeSource('1.0.0'),
      headSource: makeSource('1.0.0'),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('without bumping NATIVE_HOST_API_VERSION');
  });

  it.each(['1.0.1', '1.1.0', '2.0.0'])('passes on valid bump to %s when guarded Swift module changes', (next) => {
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: ['packages/clients/po-native/modules/po-device-key/ios/PoDeviceKeyModule.swift'],
      baseSource: makeSource('1.0.0'),
      headSource: makeSource(next),
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.join('\n')).toContain('human code review');
  });

  it('fails when removing a NATIVE_HOST_MODULE_IDS entry with only a minor or patch bump', () => {
    const baseSource = makeSource('1.0.0', ['react', '@agimon-ai/po-core/native', 'expo-haptics']);
    const headSource = makeSource('1.1.0', ['react', '@agimon-ai/po-core/native']);
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: ['packages/core/po-core/src/constants/nativeHost.ts'],
      baseSource,
      headSource,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('expo-haptics');
    expect(result.errors.join('\n')).toContain('major');
  });

  it('passes when removing a NATIVE_HOST_MODULE_IDS entry with a major bump', () => {
    const baseSource = makeSource('1.0.0', ['react', '@agimon-ai/po-core/native', 'expo-haptics']);
    const headSource = makeSource('2.0.0', ['react', '@agimon-ai/po-core/native']);
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: ['packages/core/po-core/src/constants/nativeHost.ts'],
      baseSource,
      headSource,
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('fails on invalid NATIVE_HOST_API_VERSION syntax', () => {
    const result = checker.evaluateNativeHostApiVersion({
      changedFiles: [],
      baseSource: makeSource('1.0.0'),
      headSource: makeSource('1.0.0-alpha.1'),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('Invalid or missing NATIVE_HOST_API_VERSION');
  });

  it('fails closed on unresolvable --base ref and passes on a valid pre-constant base commit', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-native-host-api-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    try {
      git('init');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.test');
      fs.writeFileSync(path.join(cwd, 'README.md'), 'init\n');
      git('add', '.');
      git('commit', '-m', 'base before nativeHost constant');
      const baseSha = git('rev-parse', 'HEAD');

      const constFile = path.join(cwd, checker.NATIVE_HOST_CONSTANTS_PATH);
      fs.mkdirSync(path.dirname(constFile), { recursive: true });
      fs.writeFileSync(constFile, makeSource('1.0.0') + '\n');
      git('add', '.');
      git('commit', '-m', 'introduce nativeHost constant');

      // Valid base commit predating nativeHost.ts must pass.
      expect(checker.runCli(['--base', baseSha], cwd)).toBe(0);

      // Unresolvable base ref must fail closed (non-zero exit).
      expect(checker.runCli(['--base', 'nonexistent-base-ref'], cwd)).toBe(1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('generated native bundles', () => {
  const check = (source: string) => checker.checkBundle(source, 'ui.js', new Set(['react']));
  it('reads the generated requirements without running plugin code', () => {
    const guard = `;(function(requirements) {
      for (var i = 0; i < requirements.length; i++) {
        var id = requirements[i][0], value;
        try { value = require(id); } catch (cause) { fail(id, null); }
      }
    })([["react",["createElement"]]]);`;
    expect(() => check(`${guard}require('react'); throw Error();`)).not.toThrow();
    expect(() => check(guard.replace('react', 'unsupported'))).toThrow(/unsupported/);
    expect(() => check(`${guard}require(id);`)).toThrow(/unsupported/);
  });
  it.each(['', 'require(', 'require(variable)', 'require("missing")', 'import("missing")'])(
    'rejects invalid or unsupported code: %s',
    (source) => expect(() => check(source)).toThrow(),
  );
});
