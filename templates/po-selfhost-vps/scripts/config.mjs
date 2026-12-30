// Single source of truth for the starter's inputs, shared by alchemy.run.ts and deploy.mjs.
// Everything is validated here because these values end up in a remote shell command.

export const DEFAULTS = {
  // Exact pins. Bump both together after checking the registry; never "latest".
  poVersion: '0.0.0-alpha.170',
  poWebVersion: '0.0.0-alpha.169',
  serviceUser: 'po-agent',
  webPort: 7533,
  headlessPort: 7534,
};

export class ConfigError extends Error {}

const SSH_TARGET = /^([A-Za-z0-9][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const USER_NAME = /^[a-z_][a-z0-9_-]{0,30}$/;
const INSTALL_ID = /^[A-Za-z0-9-]{8,64}$/;

const port = (name, value) => {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new ConfigError(`${name} must be an integer from 1024 to 65535, got "${value}"`);
  }
  return n;
};

const match = (name, value, pattern, hint) => {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ConfigError(`${name} ${hint}, got "${value ?? ''}"`);
  }
  return value;
};

/**
 * Turns raw environment values into a validated configuration.
 * `installId` is required: deploy.mjs supplies it from the local `.po-selfhost/install-id` file.
 */
export const resolveConfig = (env) => {
  const sshTarget = match(
    'PO_VPS_SSH_TARGET',
    env.PO_VPS_SSH_TARGET,
    SSH_TARGET,
    'must be "host" or "user@host" (use an ~/.ssh/config alias for anything else)',
  );
  const sshPort = env.PO_VPS_SSH_PORT ? port('PO_VPS_SSH_PORT', env.PO_VPS_SSH_PORT) : undefined;
  // Optional ssh_config file (passed as -F) for keys and known_hosts kept outside ~/.ssh.
  const sshConfig = env.PO_VPS_SSH_CONFIG
    ? match('PO_VPS_SSH_CONFIG', env.PO_VPS_SSH_CONFIG, /^[^\n\0]+$/, 'must be a single-line file path')
    : undefined;
  const poVersion = match(
    'PO_VPS_PO_VERSION',
    env.PO_VPS_PO_VERSION || DEFAULTS.poVersion,
    EXACT_VERSION,
    'must be an exact version such as 0.0.0-alpha.170',
  );
  const poWebVersion = match(
    'PO_VPS_PO_WEB_VERSION',
    env.PO_VPS_PO_WEB_VERSION || DEFAULTS.poWebVersion,
    EXACT_VERSION,
    'must be an exact version such as 0.0.0-alpha.169',
  );
  const serviceUser = match(
    'PO_VPS_SERVICE_USER',
    env.PO_VPS_SERVICE_USER || DEFAULTS.serviceUser,
    USER_NAME,
    'must be a lowercase unix user name',
  );
  if (serviceUser === 'root') {
    throw new ConfigError('PO_VPS_SERVICE_USER must not be root');
  }
  const webPort = port('PO_VPS_WEB_PORT', env.PO_VPS_WEB_PORT || DEFAULTS.webPort);
  const headlessPort = port('PO_VPS_HEADLESS_PORT', env.PO_VPS_HEADLESS_PORT || DEFAULTS.headlessPort);
  if (webPort === headlessPort) {
    throw new ConfigError('PO_VPS_WEB_PORT and PO_VPS_HEADLESS_PORT must differ');
  }
  const installId = match(
    'PO_VPS_INSTALL_ID',
    env.PO_VPS_INSTALL_ID,
    INSTALL_ID,
    'must be 8 to 64 letters, digits or dashes',
  );
  return { sshTarget, sshPort, sshConfig, poVersion, poWebVersion, serviceUser, webPort, headlessPort, installId };
};
