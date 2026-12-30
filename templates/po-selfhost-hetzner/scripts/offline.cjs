// Only empty-project discovery is simulated. No request reaches a socket.
const { appendFileSync } = require('node:fs');
const deny = (detail = 'socket') => {
  appendFileSync(process.env.PO_OFFLINE_AUDIT, `DENIED ${detail}\n`);
  throw new Error('Network and SSH are forbidden in the offline plan');
};
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://registry.npmjs.org/-/package/alchemy/dist-tags') {
    appendFileSync(process.env.PO_OFFLINE_AUDIT, 'version-check\n');
    return Response.json({ latest: '2.0.0-beta.87' });
  }
  const parsed = new URL(String(url));
  if (parsed.origin !== 'https://api.hetzner.cloud' || (init?.method ?? 'GET') !== 'GET') return deny(String(url));
  const collection = { '/v1/firewalls': 'firewalls', '/v1/servers': 'servers' }[parsed.pathname];
  if (!collection) return deny(String(url));
  appendFileSync(process.env.PO_OFFLINE_AUDIT, `${collection}\n`);
  return new Response(JSON.stringify({ [collection]: [], meta: { pagination: { next_page: null } } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
for (const name of ['node:http', 'node:https']) {
  const mod = require(name);
  mod.request = deny;
  mod.get = deny;
}
const net = require('node:net');
net.connect = deny;
net.createConnection = deny;
net.Socket.prototype.connect = deny;
require('node:tls').connect = deny;
require('node:module').syncBuiltinESMExports();
