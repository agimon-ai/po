import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const marker = 'PO_SELFHOST_INSTALL_ID';
const notFound = 10007;
const hexId = /^[a-f0-9]{32}$/;

export function resolveTarget(env) {
  const { CLOUDFLARE_ACCOUNT_ID: account, PO_CF_INSTALL_ID: installId, PO_CF_ACTION: action, PO_CF_MODEL: model } = env;
  if (!hexId.test(account ?? '')) throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the 32-character account ID.');
  if (!hexId.test(installId ?? '')) throw new Error('Set PO_CF_INSTALL_ID to 32 lowercase hex characters.');
  if (action !== 'create' && action !== 'update') throw new Error('Set PO_CF_ACTION to create or update.');
  const provider = env.PO_CF_PROVIDER ?? 'openrouter';
  if (provider !== 'openrouter' && provider !== 'openai')
    throw new Error('Set PO_CF_PROVIDER to openrouter or openai.');
  const modelId = provider === 'openai' ? /^[\w.-]+$/ : /^[\w.-]+\/[\w.:-]+$/;
  if (!modelId.test(model ?? '')) throw new Error(`Set PO_CF_MODEL to a valid ${provider} model ID.`);
  return { account, installId, action, provider, model, worker: `po-${installId}` };
}

// ponytail: This check is not a deploy lock. Operators must serialize writes; a multi-writer workflow would need provider-side fencing.
export async function verifyTarget(target, token, request = fetch) {
  const { account, worker, installId, action } = target;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}/settings`;
  let response;
  let payload;
  try {
    response = await request(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    payload = await response.json();
  } catch {
    throw new Error('Could not verify Worker ownership with the Cloudflare API. No deploy was attempted.');
  }
  if (
    response.status === 404 &&
    payload?.success === false &&
    payload.errors?.length === 1 &&
    payload.errors[0]?.code === notFound
  ) {
    if (action === 'create') return;
    throw new Error('The Worker is missing. Refusing to create replacement storage during an update.');
  }
  if (!response.ok || payload?.success !== true || !Array.isArray(payload.result?.bindings)) {
    throw new Error(`Cloudflare did not confirm Worker ownership (HTTP ${response.status}).`);
  }
  if (action === 'create') throw new Error('This Worker already exists. Create mode never overwrites a Worker.');
  if (!payload.result.bindings.some((b) => b?.name === marker && b.type === 'plain_text' && b.text === installId)) {
    throw new Error('This Worker does not belong to this starter installation.');
  }
}

export function validateSecrets(path) {
  const explanation =
    'PO_CF_SECRETS_FILE must be an absolute path to a private JSON file owned by you with only PO_ATTACH_TOKEN, PO_PROVIDER_API_KEY and PO_ORG_KEY_WRAP.';
  let secrets;
  try {
    const stat = path && isAbsolute(path) && lstatSync(path);
    if (stat && stat.isFile() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.() && stat.size <= 16_384) {
      secrets = JSON.parse(readFileSync(path, 'utf8'));
    }
  } catch {
    // The original error can contain secret values or paths.
    throw new Error(explanation);
  }
  const token = secrets?.PO_ATTACH_TOKEN;
  const apiKey = secrets?.PO_PROVIDER_API_KEY;
  const wrap = secrets?.PO_ORG_KEY_WRAP;
  const valid =
    secrets &&
    Object.keys(secrets).length === 3 &&
    typeof token === 'string' &&
    /^[\x21-\x7e]{32,512}$/.test(token) &&
    typeof apiKey === 'string' &&
    /^[\x21-\x7e]{1,4096}$/.test(apiKey) &&
    typeof wrap === 'string' &&
    /^[\x21-\x7e]{32,512}$/.test(wrap) &&
    wrap !== token;
  if (!valid) throw new Error(explanation);
}

async function main(args, env) {
  const childEnv = {
    PATH: env.PATH,
    HOME: env.HOME,
    TMPDIR: env.TMPDIR,
    CI: '1',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG_SANITIZE: 'true',
  };
  const published = dirname(require.resolve('@agimon-ai/po-cloudflare/package.json'));
  const wrangler = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');
  const flags = ['deploy', '--config', join(published, 'wrangler.jsonc')];
  if (args.length === 1 && args[0] === '--dry-run') {
    flags.push('--name', 'po-local-validation', '--dry-run');
  } else if (args.length === 1 && args[0] === '--apply') {
    const target = resolveTarget(env);
    const token = env.CLOUDFLARE_API_TOKEN;
    if (!token || /\s/.test(token)) throw new Error('Set CLOUDFLARE_API_TOKEN for the selected account.');
    const secretsFile = env.PO_CF_SECRETS_FILE;
    if (target.action === 'create') {
      validateSecrets(secretsFile);
      flags.push('--secrets-file', secretsFile);
    } else if (secretsFile) {
      throw new Error(
        'Unset PO_CF_SECRETS_FILE for updates. The pinned Wrangler retains existing secrets; replacing the wrapping key would strand stored credentials.',
      );
    }
    await verifyTarget(target, token);
    childEnv.CLOUDFLARE_API_TOKEN = token;
    childEnv.CLOUDFLARE_ACCOUNT_ID = target.account;
    flags.push(
      '--name',
      target.worker,
      '--var',
      `${marker}:${target.installId}`,
      '--var',
      `PO_DEFAULT_PROVIDER:${target.provider}`,
      '--var',
      `PO_DEFAULT_MODEL:${target.model}`,
    );
  } else {
    throw new Error('Use npm run plan, npm run deploy, or npm run dry-run.');
  }
  const result = spawnSync(process.execPath, [wrangler, ...flags], { cwd: published, env: childEnv, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Cloudflare starter failed.'}\n`);
    process.exitCode = 1;
  }
}
