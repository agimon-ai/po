import type { Simctl, SimDevice, SimRuntime } from '../../src/services/simctl/type';

export const RUNTIMES: SimRuntime[] = [
  {
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
    name: 'iOS 18.0',
    version: '18.0',
    platform: 'iOS',
    isAvailable: true,
    supportedDeviceTypes: [
      { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', name: 'iPhone 16', productFamily: 'iPhone' },
      { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-15', name: 'iPhone 15', productFamily: 'iPhone' },
    ],
  },
];

export interface FakeSimctl extends Simctl {
  readonly calls: string[];
  readonly devices: Map<string, SimDevice>;
  /** Makes the next call of `name` throw. */
  failNext(name: string): void;
}

/** An in-memory device set that records every call as `name udid`. */
export function createFakeSimctl(deviceSet = '/po/ios/devices'): FakeSimctl {
  const calls: string[] = [];
  const devices = new Map<string, SimDevice>();
  const failures = new Set<string>();
  let counter = 0;
  const record = (name: string, ...args: string[]) => {
    calls.push([name, ...args].join(' '));
    if (failures.delete(name)) throw new Error(`${name} failed`);
  };
  const setState = (udid: string, state: string) => {
    const device = devices.get(udid);
    if (device === undefined) throw new Error(`no device ${udid}`);
    devices.set(udid, { ...device, state });
  };
  return {
    deviceSet,
    calls,
    devices,
    failNext: (name) => failures.add(name),
    async checkXcode() {
      record('checkXcode');
    },
    async listDevices() {
      record('listDevices');
      return [...devices.values()];
    },
    async listRuntimes() {
      record('listRuntimes');
      return RUNTIMES;
    },
    async create(name, spec) {
      record('create', name);
      counter += 1;
      const udid = `00000000-0000-0000-0000-${String(counter).padStart(12, '0')}`;
      devices.set(udid, {
        udid,
        name,
        state: 'Shutdown',
        deviceTypeIdentifier: spec.deviceType,
        runtime: spec.runtime,
        isAvailable: true,
      });
      return udid;
    },
    async boot(udid) {
      record('boot', udid);
      setState(udid, 'Booted');
    },
    async shutdown(udid) {
      record('shutdown', udid);
      setState(udid, 'Shutdown');
    },
    async shutdownAll() {
      record('shutdownAll');
      for (const udid of devices.keys()) setState(udid, 'Shutdown');
    },
    async erase(udid) {
      record('erase', udid);
    },
    async remove(udid) {
      record('remove', udid);
      devices.delete(udid);
    },
    async install(udid, appPath) {
      record('install', udid, appPath);
    },
    async uninstall(udid, bundleId) {
      record('uninstall', udid, bundleId);
    },
    async launch(udid, bundleId) {
      record('launch', udid, bundleId);
      return 4242;
    },
    async terminate(udid, bundleId) {
      record('terminate', udid, bundleId);
      return true;
    },
    async openUrl(udid, url) {
      record('openUrl', udid, url);
    },
    async resetPrivacy(udid) {
      record('resetPrivacy', udid);
    },
    async screenshot(udid, filePath) {
      record('screenshot', udid, filePath);
    },
    async logs(udid) {
      record('logs', udid);
      return 'one\ntwo\n\nthree\n';
    },
    async bundleIdOf(appPath) {
      record('bundleIdOf', appPath);
      return 'com.example.app';
    },
  };
}
