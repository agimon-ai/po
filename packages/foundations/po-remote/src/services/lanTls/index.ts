import type { PoHostCryptoService } from '@agimon-ai/po-contract';
import { Base64Url } from 'effect/encoding';

import { sha256 } from '../remoteBytes';

const MAX_PORT = 65_535;
const HANDSHAKE_TIMEOUT_MS = 10_000;

/**
 * An opt-in HTTPS listener on one private-network interface. PEM text, not paths: the host reads the
 * files, this package never touches the filesystem for them.
 */
export interface LanTlsOptions {
  /** An RFC 1918 IPv4 literal (loopback is accepted too). Never a wildcard, a hostname or a public address. */
  address: string;
  /** Defaults to 0, which lets the system pick. */
  port?: number;
  cert: string;
  key: string;
}

/** What a bound listener needs, checked once at bind time so a bad file fails loudly and early. */
export interface PreparedLanTls {
  address: string;
  port: number;
  tls: { cert: string; key: string; minVersion: 'TLSv1.2'; handshakeTimeout: number };
  /** Base64url SHA-256 of the served leaf certificate's DER: the `p` value the pairing QR carries. */
  certificateSha256: string;
}

/** 10/8, 172.16/12, 192.168/16, and 127/8 so tests and local tools can bind where no LAN exists. */
function privateIPv4(address: string): boolean {
  const octets = address.split('.');
  // Canonical dotted IPv4 form only: `010.0.0.1` can mean two different hosts to two different parsers.
  if (octets.length !== 4 || octets.some((octet) => !/^(?:0|[1-9]\d{0,2})$/u.test(octet) || Number(octet) > 255))
    return false;
  const [first, second] = octets.map(Number) as [number, number];
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/** The origin a phone connects to, and the one every device signature is bound to. */
export function lanOrigin(address: string, port: number): string {
  return new URL(`https://${address}:${String(port)}`).origin;
}

/**
 * Refuses anything that could widen the exposure: a wildcard or hostname, a public address, a certificate
 * that does not belong to the key or the address, or one that is not valid now. Errors never carry key text.
 */
export function prepareLanTls(
  hostCrypto: PoHostCryptoService,
  options: LanTlsOptions,
  now: number = Date.now(),
): PreparedLanTls {
  if (!privateIPv4(options.address))
    throw new Error(
      'The LAN address must be one private IPv4 address of this computer, never a wildcard or a hostname.',
    );
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) throw new Error('The LAN port must be 0 to 65535.');
  if (!hostCrypto.parseX509) throw new Error('LAN TLS requires X.509 certificate parsing.');
  let certificate: ReturnType<NonNullable<PoHostCryptoService['parseX509']>>;
  try {
    certificate = hostCrypto.parseX509(options.cert);
  } catch {
    throw new Error('The LAN TLS certificate is not a valid PEM certificate.');
  }
  let matches: boolean;
  try {
    matches = certificate.checkPrivateKey(options.key);
  } catch {
    throw new Error('The LAN TLS key is not a valid PEM private key.');
  }
  if (!matches) throw new Error('The LAN TLS key does not belong to the certificate.');
  if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo))
    throw new Error('The LAN TLS certificate is expired or not yet valid.');
  // The phone checks the address against the certificate, so a certificate for another name could never connect.
  if (certificate.checkIP(options.address) === undefined)
    throw new Error('The LAN TLS certificate does not list the LAN address as an IP name.');
  return {
    address: options.address,
    port,
    tls: { cert: options.cert, key: options.key, minVersion: 'TLSv1.2', handshakeTimeout: HANDSHAKE_TIMEOUT_MS },
    certificateSha256: Base64Url.encode(sha256(hostCrypto, certificate.raw)),
  };
}
