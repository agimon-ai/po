import type { BrokerEndpoint } from '../../types/sandboxHarness';
import {
  BROKER_ADDRESS_ENV,
  BROKER_CONTAINER_PORT,
  BROKER_HOST_GATEWAY,
  BROKER_PORT_ENV,
  BROKER_PROVIDERS_ENV,
  BROKER_SOCKET_CONTAINER_PATH,
  BROKER_SOCKET_ENV,
} from '../sandboxBridge';
import { filterSandboxEnvironment, isCredentialEnvName } from '../sandboxEnvironment';

/** Host broker facts a container plan projects into mounts and environment. */
export interface SandboxPlanBroker {
  endpoint: BrokerEndpoint;
  token: string;
  providers: readonly string[];
  /** Credential variables whose value the container receives as the token. */
  withheldEnv: readonly string[];
}

/**
 * Replaces every credential in the container with the broker's session token.
 *
 * Dropping all credential-shaped variables first is what makes the promise
 * hold for providers the broker does not carry: an unbrokered key would
 * otherwise stay readable inside the container.
 */
function brokeredEnvironment(filtered: Record<string, string>, broker: SandboxPlanBroker): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(filtered)) {
    if (!isCredentialEnvName(name)) environment[name] = value;
  }
  for (const name of broker.withheldEnv) environment[name] = broker.token;
  if (broker.endpoint.transport === 'unix') {
    environment[BROKER_SOCKET_ENV] = BROKER_SOCKET_CONTAINER_PATH;
    // Only the bridge reads this, and only a socket needs the bridge.
    environment[BROKER_PORT_ENV] = String(BROKER_CONTAINER_PORT);
  } else {
    environment[BROKER_ADDRESS_ENV] = `${BROKER_HOST_GATEWAY}:${broker.endpoint.port}`;
  }
  environment[BROKER_PROVIDERS_ENV] = broker.providers.join(',');
  return environment;
}

/**
 * The environment a sandboxed session runs with: the allowlisted host
 * variables, with every credential substituted by the broker token.
 */
export function containerEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  broker?: SandboxPlanBroker,
): Record<string, string> {
  const filtered = filterSandboxEnvironment(environment);
  return broker ? brokeredEnvironment(filtered, broker) : filtered;
}
