export const IOS_NAMESPACE = 'ios';
export const IOS_PACKAGE = '@agimon-ai/po-ios';
export const IOS_POOL_SERVICE = 'po/ios-pool';

/** `<po home>/ios/devices` is the simulator device set Po owns; the person's own simulators live elsewhere. */
export const IOS_DIRECTORY = 'ios';
export const IOS_DEVICE_SET_DIRECTORY = 'devices';
export const IOS_DEVICE_NAME_PREFIX = 'po-pool-';

export const IOS_POOL_DEFAULTS = {
  minBooted: 0,
  maxBooted: 2,
  maxDevices: 4,
  idleShutdownMinutes: 10,
  waitTimeoutSeconds: 120,
} as const;

export const JANITOR_INTERVAL_MS = 60_000;
export const QUEUE_POLL_MS = 750;
/** A set member with no row must stay orphaned this long before it is deleted, so a create in flight survives. */
export const ORPHAN_GRACE_MS = 5 * 60_000;
export const SIMCTL_TIMEOUT_MS = 120_000;
export const BOOT_TIMEOUT_MS = 300_000;
export const MAX_COMMAND_OUTPUT_CHARS = 8 * 1024 * 1024;
export const SCREENSHOT_MAX_PIXELS = 1200;
export const LOG_DEFAULT_SECONDS = 60;
export const LOG_DEFAULT_LINES = 200;
/** A phone app's console: lines kept per device, and how long devicectl stays attached before it is stopped. */
export const CONSOLE_MAX_LINES = 5000;
export const CONSOLE_MAX_MS = 12 * 60 * 60_000;

/** Fixed tool path: never the server's own PATH. */
export const IOS_TOOL_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

export const IOS_ERROR_CODES = [
  'IOS_UNSUPPORTED_HOST',
  'IOS_NO_XCODE',
  'IOS_NO_RUNTIME',
  'IOS_POOL_BUSY',
  'IOS_NO_LEASE',
  'IOS_LEASE_LOST',
  'IOS_COMMAND_FAILED',
  'IOS_INVALID_ARGUMENT',
  'IOS_HELPER_UNAVAILABLE',
  'IOS_ELEMENT_STALE',
  'IOS_AMBIGUOUS',
  'IOS_NO_MATCH',
  'IOS_OBSERVE_TOO_LARGE',
] as const;

/** The resident Swift helper that reads accessibility and sends touches; built from source on first use. */
export const HELPER_PRODUCT = 'po-ios-sim-helper';
export const HELPER_PROTOCOL_VERSION = 2;
export const HELPER_SOURCE_DIRECTORY = 'native/sim-helper';
/** Every file the helper build reads; their contents key the build cache. A contract test keeps this list complete. */
export const HELPER_SOURCES = [
  'Package.swift',
  'Sources/PoIosCore/Protocol.swift',
  'Sources/PoIosCore/Compaction.swift',
  'Sources/PoIosSimHelper/main.swift',
  'Sources/PoIosSimHelper/PrivateApis.swift',
  'Sources/PoIosSimHelper/Backends.swift',
  'Sources/PoIosSimHelper/ScreenRecorder.swift',
  'Tests/PoIosCoreTests/ProtocolTests.swift',
  'Tests/PoIosCoreTests/CompactionTests.swift',
] as const;
export const HELPER_NATIVE_DIRECTORY = 'native';
export const HELPER_BUILD_LOCK = 'helper-build';
export const HELPER_TIMEOUT_MS = 15_000;
export const HELPER_BUILD_TIMEOUT_MS = 10 * 60_000;
export const HELPER_MAX_RESTARTS = 3;
export const HELPER_RESTART_WINDOW_MS = 5 * 60_000;
export const HELPER_MAX_LINE_CHARS = 8 * 1024 * 1024;

export const WAIT_POLL_MS = 250;
export const WAIT_MAX_POLL_MS = 1000;
export const WAIT_DEFAULT_MS = 10_000;
export const SETTLE_DEFAULT_MS = 5000;
export const SETTLE_QUIET_MS = 500;
export const AMBIGUOUS_CANDIDATES = 5;
export const SWIPE_DEFAULT_MS = 300;
export const RECORDING_DEFAULT_SECONDS = 600;
/** A recorder that exits this soon after starting failed to start. */
export const RECORDING_EARLY_EXIT_MS = 2000;
/** How long a stopped recorder may take to finalize its file before it is killed. */
export const RECORDING_FINALIZE_MS = 10_000;
export const HARDWARE_BUTTONS = ['home', 'lock', 'siri', 'volumeUp', 'volumeDown'] as const;
