// Only empty-account discovery is simulated. No request reaches a socket.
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
  const action = new URLSearchParams(String(init?.body)).get('Action');
  if (String(url) !== 'https://ec2.us-east-1.amazonaws.com/') return deny(String(url));
  const sets = { DescribeSecurityGroups: 'securityGroupInfo', DescribeInstances: 'reservationSet' };
  if (!Object.hasOwn(sets, action)) return deny(String(url));
  appendFileSync(process.env.PO_OFFLINE_AUDIT, `${action}\n`);
  return new Response(
    `<?xml version="1.0"?><${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>offline</requestId><${sets[action]}/></${action}Response>`,
    {
      status: 200,
      headers: { 'Content-Type': 'text/xml' },
    },
  );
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
