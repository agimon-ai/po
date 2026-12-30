import { nodeLocalFiles } from '@agimon-ai/po-host-node';

import { AuthWebPages } from './index';

export const meta = {
  title: 'Cloud/Browser authentication',
  tags: ['style-system', 'mockup', 'po-web', 'native-html'],
};
export default meta;

const pages = new AuthWebPages(
  {
    authBase: '/api/auth',
    signIn: '/auth/sign-in',
    ownerSession: '/api/owner/session',
    csrfHeader: 'x-po-csrf',
    forgotPassword: '/api/auth/browser/forgot-password',
    resetPassword: '/api/auth/browser/reset-password',
  },
  () => 'story-nonce',
);

function fileUrlToLocalPath(url: URL): string {
  const decoded = decodeURIComponent(url.pathname);
  if (url.host) return `//${url.host}${decoded}`;
  return /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function readAssetBase64(asset: URL): Promise<string> {
  const handle = await nodeLocalFiles.open(fileUrlToLocalPath(asset));
  try {
    const { size } = await handle.stat();
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return bytesToBase64(bytes.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

async function preview(state = 'email') {
  const response = pages.signIn(
    { emailPassword: true, magicLink: true, passwordReset: true, emailOtp: true, google: true, github: true },
    '/',
    '/sign-in-art',
  );
  let html = await response.text();
  for (const name of ['grain', 'top-left', 'bottom-left', 'right']) {
    const asset = new URL(
      '../../../../../ui/po-backdrop-bamboo/src/extensions/(frontend)/fill/_lib/assets/night-' + name + '.webp',
      import.meta.url,
    );
    html = html.replace(
      '/sign-in-art/night-' + name + '.webp',
      'data:image/webp;base64,' + (await readAssetBase64(asset)),
    );
  }
  return html.replace(
    '</script>',
    `
const fixture=${JSON.stringify(state)};
if(fixture==='options')$('more').open=true;
else if(fixture!=='email'){
  expected=address.value='alex@example.test';otp.value='042';consumed=fixture==='retry';show(fixture);sync();
}
` + '</script>',
  );
}

export const Playground = { render: () => preview() };
export const Code = { render: () => preview('code') };
export const MoreOptions = { render: () => preview('options') };
export const SessionRetry = { render: () => preview('retry') };
export const AccountChanged = { render: () => preview('conflict') };
export const ForgotPassword = { render: () => pages.forgotPassword().text() };
export const ResetPassword = {
  render: async () => (await pages.resetPassword().text()).replace("params.get('token')||''", "'fixture'"),
};
