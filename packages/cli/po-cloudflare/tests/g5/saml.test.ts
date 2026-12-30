import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

// Resolve existing transitive dependencies without adding a workspace dependency.
const require = createRequire(import.meta.url);
const samlRequire = createRequire(createRequire(require.resolve('@better-auth/sso')).resolve('samlify'));
const { SignedXml } = samlRequire('xml-crypto') as {
  SignedXml: new (options: { privateKey: string; publicCert: string }) => {
    signatureAlgorithm: string;
    canonicalizationAlgorithm: string;
    addReference(options: { xpath: string; transforms: string[]; digestAlgorithm: string }): void;
    computeSignature(xml: string, options: { location: { reference: string; action: string } }): void;
    getSignedXml(): string;
  };
};

let server: TestHarness;
let directory: string;
let cert: string;
let key: string;
const ACS = 'https://identity.example/api/auth/sso/saml2/sp/acs/g5';

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'po-g5-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=G5 test IdP',
      '-keyout',
      join(directory, 'key.pem'),
      '-out',
      join(directory, 'cert.pem'),
    ],
    { stdio: 'pipe' },
  );
  cert = readFileSync(join(directory, 'cert.pem'), 'utf8');
  key = readFileSync(join(directory, 'key.pem'), 'utf8');
  server = createTestHarness({
    root: resolve(import.meta.dirname),
    workers: [{ configPath: 'wrangler.jsonc', vars: { IDP_CERT: cert } }],
  });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function signedResponse(): string {
  const issued = new Date().toISOString();
  const expires = new Date(Date.now() + 120_000).toISOString();
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${randomUUID()}" Version="2.0" IssueInstant="${issued}" Destination="${ACS}">
<saml:Issuer>https://idp.example</saml:Issuer>
<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
<saml:Assertion ID="_${randomUUID()}" Version="2.0" IssueInstant="${issued}">
<saml:Issuer>https://idp.example</saml:Issuer>
<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">g5@example.com</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData Recipient="${ACS}" NotOnOrAfter="${expires}"/></saml:SubjectConfirmation></saml:Subject>
<saml:Conditions NotBefore="${issued}" NotOnOrAfter="${expires}"><saml:AudienceRestriction><saml:Audience>https://identity.example</saml:Audience></saml:AudienceRestriction></saml:Conditions>
<saml:AuthnStatement AuthnInstant="${issued}" SessionIndex="_${randomUUID()}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>
</saml:Assertion></samlp:Response>`;
  const signature = new SignedXml({ privateKey: key, publicCert: cert });
  signature.signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  signature.canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  signature.addReference({
    xpath: "//*[local-name()='Assertion']",
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  signature.computeSignature(xml, {
    location: { reference: "//*[local-name()='Assertion']/*[local-name()='Issuer']", action: 'after' },
  });
  return signature.getSignedXml();
}

function postAssertion(xml: string) {
  return server.fetch(ACS, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString('base64') }).toString(),
  });
}

it('bundles and generates SAML SP metadata in workerd', async () => {
  const response = await server.fetch('https://identity.example/api/auth/sso/saml2/sp/metadata?providerId=g5');
  const xml = await response.text();
  expect(response.status, xml).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/xml');
  expect(xml).toContain('EntityDescriptor');
  expect(xml).toContain('WantAssertionsSigned="true"');
  expect(xml).toContain(ACS);
});

it('verifies a signed assertion in workerd and creates a session', async () => {
  const response = await postAssertion(signedResponse());
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).not.toContain('error=');
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  expect(cookie).toContain('session_token');
  const session = await server.fetch('https://identity.example/api/auth/get-session', { headers: { cookie } });
  expect(await session.json()).toMatchObject({ user: { email: 'g5@example.com' } });
});

it('refuses a tampered assertion without creating a session', async () => {
  const response = await postAssertion(signedResponse().replace('g5@example.com', 'attacker@example.com'));
  expect(response.status).toBe(302);
  const redirect = new URL(response.headers.get('location')!);
  expect(redirect.searchParams.get('error_description')).toBe('Invalid SAML response');
  expect(response.headers.get('set-cookie') ?? '').not.toContain('session_token');
});
