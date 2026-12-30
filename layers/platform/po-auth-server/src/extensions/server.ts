import { PO_LANG_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_API_PEER_ADDRESS_HEADER, type PoApi } from '@agimon-ai/po-core/packageApi';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow, PO_SPACE_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineRoot, defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_TEAM_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SQLITE_CONTRACT,
  type PoAuditEntry,
} from '@agimon-ai/po-core/serverPlugin';
import { WebSecurityCrypto } from '@agimon-ai/po-web-security/deviceProof';
import { Effect, Path } from 'effect';

import { identityConfiguration } from '../services/identityConfiguration';
import { readOrCreateFile } from '../services/identityConfiguration/sync';
import { OWNER_BOOTSTRAP_TTL_MS } from '../services/identityHome';
import { acquireIdentityHome, identityCallbacks, recoveryScheduler } from '../services/identityLifecycle';
import { createIdentityPairing } from '../services/identityPairing';
import { IDENTITY_WEB_ROUTES, identityWebResponse } from '../services/identityWebRoutes';
import { createSharedSpaceProvider, sharedSpaceRoot } from '../services/sharedSpace';

/** The issuer a first start stores when PO_IDENTITY_ISSUER is unset. Later starts keep the stored one. */
const DEFAULT_ISSUER = 'http://localhost:7533';
const KEY_WRAP_FILE = 'identity-key-wrap';
/** Tokens, sessions and passkeys are bound to the issuer, so it is stored once and never follows the port. */
const ISSUER_FILE = 'identity-issuer';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MINUTE_MS = 60_000;

interface IdentityRoot {
  readonly fetch: (request: Request) => Promise<Response>;
}

/** Only selected global compositions install an issuer. Pairing-only hosts keep the attach gate. */
const identityRoot = defineRoot(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const fs = yield* PO_FS_CONTRACT;
    const sqlite = yield* PO_SQLITE_CONTRACT;
    const webSecurityCrypto = yield* WebSecurityCrypto;
    const environment = host.context.environment;
    if (!environment) return yield* Effect.die(new Error('Identity home requires an admitted server environment'));
    const homeDirectory = host.context.homeDirectory;
    if (!homeDirectory) return yield* Effect.die(new Error('Identity home requires an admitted home directory'));
    const notice = (message: string) => host.context.onNotice(message);
    // Fixed stage names only. Never include issuer, paths, exceptions or bootstrap material.
    let stage = 'configuration';
    let since = performance.now();
    const startupStage = (next: string) => {
      const elapsed = Math.round(performance.now() - since);
      if (elapsed >= 1000) notice(`Identity startup: ${stage} took ${elapsed}ms.`);
      stage = next;
      since = performance.now();
    };
    // A stuck stage never reports its duration. Identify it before the host apply deadline.
    yield* Effect.forkScoped(
      Effect.sleep(5000).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (stage !== 'complete' && stage !== 'outbox') notice(`Identity startup still waiting: ${stage}.`);
          }),
        ),
      ),
    );
    // ponytail: issuer configuration has no hot reload; restart applies changes. Upgrade: a global config service.
    const recovery = yield* recoveryScheduler;
    // Read per call: a language pack may bind or leave while the issuer runs.
    const language = () => scope.resolve(PO_LANG_CONTRACT);
    const join = (base: string, name: string) =>
      Effect.promise(async () => getOrThrow(await fs.joinPath([base, name], BACKGROUND_CONTEXT)));
    const spaceRoot = yield* join(piAgentDirectory(environment, environment.HOME ?? homeDirectory, path), 'po-space');
    const directory = poHomeDirectory(homeDirectory, environment, path);
    const issuerFile = yield* join(directory, ISSUER_FILE);
    const wrapFile = yield* join(directory, KEY_WRAP_FILE);

    getOrThrow(yield* Effect.promise(() => fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT)));
    const configuration = identityConfiguration({
      ...environment,
      PO_IDENTITY_ISSUER:
        environment.PO_IDENTITY_ISSUER ||
        (yield* Effect.promise(() => readOrCreateFile(fs, issuerFile, () => DEFAULT_ISSUER))),
      PO_IDENTITY_JWT_KEY_WRAP:
        environment.PO_IDENTITY_JWT_KEY_WRAP ||
        (yield* Effect.promise(() =>
          readOrCreateFile(fs, wrapFile, () =>
            Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join(
              '',
            ),
          ),
        )),
    });
    startupStage('identity-open');
    const home = yield* acquireIdentityHome(
      {
        ...configuration.config,
        filename: yield* join(directory, 'identity.sqlite'),
        // A Node host signs its team in. It has no Po Cloud for a phone to connect.
        cloud: false,
        clientAddress: { header: PO_API_PEER_ADDRESS_HEADER, trustedProxies: configuration.trustedProxies },
      },
      {
        startupStage,
        crypto: webSecurityCrypto,
        sqlite,
        email: configuration.email,
        language,
        reportOverduePurge: () => notice('Identity Cloud purge overdue; pending work will retry.'),
        // A deleted team's Shared files. Its members are removed in the same step, so nobody reaches them meanwhile.
        purgePersonalOrg: async (org) => {
          getOrThrow(
            await fs.remove(
              await sharedSpaceRoot(spaceRoot, org, path),
              { recursive: true, force: true },
              BACKGROUND_CONTEXT,
            ),
          );
          return { status: 'complete', receipt: 'shared:' + org };
        },
        scheduleRecovery: recovery.scheduleRecovery,
      },
    );
    startupStage('recovery');
    yield* Effect.uninterruptible(Effect.promise(() => home.prepareRecovery()));
    startupStage('providers');
    const { invoke, drain } = yield* identityCallbacks(invocation);
    const { config, trustedProxies } = configuration;
    // Shared exists while this issuer does: removing the identity layer removes it with this generation.
    const shared = createSharedSpaceProvider({
      issuer: config.issuer,
      spaceRoot,
      path,
      isMember: async (subject, org) => (await invoke(() => home.isOrgMember(subject, org))) === true,
    });
    const stopSpace = scope.follow(PO_SPACE_CONTRACT, (space) => space.registerProvider(shared));
    yield* Effect.addFinalizer(() => Effect.sync(stopSpace));
    const pairing = createIdentityPairing(config.issuer, home);
    yield* Effect.addFinalizer(() => Effect.sync(() => pairing.clear()));
    // The host admits this issuer's team, so it is told who is on it and when that changes.
    let teamChanged: (() => void) | undefined;
    let audit: ((entry: PoAuditEntry) => void) | undefined;
    const stopTeam = scope.follow(PO_HOST_TEAM_CONTRACT, (team) => {
      const undo = team.setSource({
        issuer: config.issuer,
        team: (owner) => invoke(() => home.ownedTeam(owner)),
        pairingAccount: (proof, request) => invoke(() => pairing.consume(proof, request)),
        settings: (subject, org) =>
          invoke(async () =>
            (await home.isOrgMember(subject, org))
              ? { yaml: (await home.readMemberSettings(subject, org)).yaml }
              : undefined,
          ),
      });
      const changed = () => team.changed();
      const recordAudit = (entry: PoAuditEntry) => team.audit(entry);
      teamChanged = changed;
      audit = recordAudit;
      return () => {
        if (teamChanged === changed) teamChanged = undefined;
        if (audit === recordAudit) audit = undefined;
        undo();
      };
    });
    yield* Effect.addFinalizer(() => Effect.sync(stopTeam));
    /**
     * The server stamps the socket peer. Behind trusted proxies the caller is further back, so the proxies' own
     * forwarded chain goes in front of the peer; without any, a forwarded header is the caller's word and is dropped.
     */
    let portWarned = false;
    /** A local issuer on one port and a browser on another means sign-in cookies and links point at the wrong place. */
    const warnOnPortMismatch = (request: Request) => {
      const requestHost = request.headers.get('host');
      const issuer = new URL(config.issuer);
      if (portWarned || !requestHost || !LOCAL_HOSTS.has(issuer.hostname)) return;
      const served = new URL(`http://${requestHost}`);
      if (!LOCAL_HOSTS.has(served.hostname) || served.port === issuer.port) return;
      portWarned = true;
      notice(
        `Sign-in uses ${config.issuer}, but this server answers on port ${served.port}. Set PO_IDENTITY_ISSUER to the address people open, then restart.`,
      );
    };
    const answer = async (request: Request): Promise<Response> => {
      warnOnPortMismatch(request);
      const forwarded = trustedProxies.length ? request.headers.get('x-forwarded-for') : null;
      const peer = request.headers.get(PO_API_PEER_ADDRESS_HEADER);
      if (forwarded && peer) {
        const headers = new Headers(request.headers);
        headers.set(PO_API_PEER_ADDRESS_HEADER, `${forwarded}, ${peer}`);
        request = new Request(request, { headers });
      }
      return (
        (await pairing.fetch(request)) ?? (await identityWebResponse(request, home, language)) ?? home.fetch(request)
      );
    };
    // Any change here may be a teammate joining, leaving or changing role, so the host reads the team again.
    const handleRequest = async (request: Request): Promise<Response> => {
      if (request.method === 'GET' || request.method === 'HEAD') return answer(request);
      // ponytail: the person is read before the request runs, so a sign-in is kept by path and outcome only.
      // Name the person from the session it creates when the log has to say who signed in.
      // A failed lookup only drops the actor from the audit entry; the request itself still runs.
      const before = audit ? await home.signedIn(request.headers).catch(() => null) : null;
      const response = await answer(request);
      // Sign-in, proof creation and device polling do not change membership or interrupt paired work.
      if (
        (response.ok || response.status >= 500) &&
        /^\/api\/auth\/(?:organization\/(?:create|delete|add-member|remove-member|update-member-role|accept-invitation|leave)|delete-user)$/u.test(
          new URL(request.url).pathname,
        )
      )
        teamChanged?.();
      audit?.({
        ...(before === null ? {} : { actor: { issuer: config.issuer, subject: before.userId, org: before.org ?? '' } }),
        action: request.method,
        resource: new URL(request.url).pathname,
        outcome:
          response.status < 400 ? 'allowed' : response.status === 401 || response.status === 403 ? 'denied' : 'failed',
      });
      return response;
    };
    const fetch = async (request: Request): Promise<Response> => {
      return (await invoke(() => handleRequest(request), request)) ?? new Response(null, { status: 503 });
    };
    yield* Effect.addFinalizer(drain);
    startupStage('owner-bootstrap');
    // Without mail nobody can sign up, so the owner's first account comes from a one-time link printed here.
    const token = config.emailConfigured
      ? undefined
      : yield* Effect.uninterruptible(Effect.promise(() => home.ownerBootstrap.issue()));
    startupStage('outbox');
    yield* recovery.start(home.runDueRecovery, notice, async () => {
      try {
        await home.drainOutbox();
      } finally {
        startupStage('complete');
      }
    });
    if (token)
      notice(
        `Create the owner account in the next ${OWNER_BOOTSTRAP_TTL_MS / MINUTE_MS} minutes: ${config.issuer}${IDENTITY_WEB_ROUTES.owner}#${token}`,
      );
    const value: IdentityRoot = { fetch };
    return value;
  }),
  {
    id: '@agimon-ai/po-auth-server/host',
    exclusive: true,
    inject: [
      PO_SERVER_HOST_CONTRACT,
      PO_SERVER_SCOPE_CONTRACT,
      PO_FS_CONTRACT,
      PO_SQLITE_CONTRACT,
      PO_HOST_CRYPTO_CONTRACT,
    ],
  },
);

const identityRoute = (basePath: string) =>
  defineRoute(
    Effect.map(identityRoot.tag, ({ fetch }): PoApi => ({
      basePath,
      publicRoutes: { paths: ['/'], authenticate: () => true },
      start: () => ({ fetch, close() {} }),
    })),
  );

export const serverPlugin = defineEffectServerPlugin({
  name: '@agimon-ai/po-auth-server',
  host: {
    roots: [identityRoot],
    // `account` is a member's own global settings, read and saved from their phone.
    contributions: { api: [identityRoute('auth'), identityRoute('networks'), identityRoute('account')] },
  },
});
export default serverPlugin;
