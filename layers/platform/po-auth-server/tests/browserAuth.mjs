// Run with node tests/browserAuth.mjs. Reuse the web client's local browser test tools.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../../../', import.meta.url);
const web = createRequire(new URL('packages/clients/po-web/package.json', root));
const { chromium } = web('@playwright/test');
const { createServer } = web('vite');
const vite = await createServer({
  root: fileURLToPath(root),
  configFile: false,
  server: { middlewareMode: true, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const { AuthWebPages } = await vite.ssrLoadModule(
    '/layers/platform/po-auth-server/src/services/authWebPages/index.ts',
  );
  const pages = new AuthWebPages({
    authBase: '/api/auth',
    invitations: '/api/owner/invitations/',
    signIn: '/auth/sign-in',
    ownerSession: '/api/owner/session',
    csrfHeader: 'x-po-csrf',
    forgotPassword: '/api/auth/browser/forgot-password',
    resetPassword: '/api/auth/browser/reset-password',
  });
  const methods = {
    emailPassword: true,
    magicLink: true,
    passwordReset: true,
    emailOtp: true,
    google: true,
    github: true,
  };
  assert.doesNotMatch(await pages.signIn({ ...methods, emailOtp: false }).text(), /id="otp"/);
  assert.match(await pages.signIn({ ...methods, emailPassword: false, magicLink: false }).text(), /id="otp"/);
  const { trustedNetworkPath } = await vite.ssrLoadModule('/packages/clients/po-web/src/pwa/networkPaths.ts');
  for (const route of ['forgot-password', 'reset-password']) assert(trustedNetworkPath('/api/auth/browser/' + route));
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.text().includes('Content Security Policy')) errors.push(msg.text());
  });
  const origin = 'https://cloud.test';
  await page.clock.install();
  let session = null,
    checks = 0,
    verifies = 0,
    sends = 0,
    limit = null;
  const requests = [];
  await context.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/sign-in-art/'))
      return route.fulfill({
        path: fileURLToPath(
          new URL(
            'layers/ui/po-backdrop-bamboo/src/extensions/(frontend)/fill/_lib/assets/' + path.split('/').at(-1),
            root,
          ),
        ),
      });
    const response =
      path === '/auth/sign-in'
        ? pages.signIn(methods, '/', '/sign-in-art')
        : path === '/api/auth/browser/forgot-password'
          ? pages.forgotPassword()
          : path === '/api/auth/browser/reset-password'
            ? pages.resetPassword()
            : null;
    if (response) return route.fulfill({ body: await response.text(), headers: Object.fromEntries(response.headers) });
    if (path === '/') return route.fulfill({ body: 'Signed in' });
    if (path === '/api/auth/bootstrap') {
      checks++;
      return route.fulfill({ json: { session } });
    }
    const body = request.postDataJSON();
    requests.push({ path, body });
    if (path === '/api/auth/email-otp/send-verification-otp') {
      sends++;
      assert.deepEqual(body, { email: 'alex@example.test', type: 'sign-in' });
      if (limit) return route.fulfill({ status: 429, ...limit });
    } else if (path === '/api/auth/sign-in/email') {
      return route.fulfill({ status: 403, json: { message: 'Access denied.' } });
    } else if (path === '/api/auth/sign-in/email-otp') {
      if (body.otp === '000000') return route.fulfill({ status: 400, json: { message: 'Invalid code.' } });
      verifies++;
      assert.deepEqual(body, { email: 'alex@example.test', otp: '012345' });
      return route.fulfill({ json: { user: { id: 'alex' } } });
    }
    return route.fulfill({ json: {} });
  });
  async function open(name) {
    const route =
      name === 'ForgotPassword'
        ? '/api/auth/browser/forgot-password'
        : name === 'ResetPassword'
          ? '/api/auth/browser/reset-password?token=fixture'
          : '/auth/sign-in';
    await page.goto(origin + route);
    await page.locator('main').waitFor();
    if (name === 'MoreOptions') {
      await page.locator('summary').focus();
      await page.keyboard.press('Enter');
      await page.locator('#start').waitFor({ state: 'hidden' });
    }
    if (['Code', 'SessionRetry', 'AccountChanged'].includes(name)) {
      await page.locator('#address').fill('alex@example.test');
      await page.keyboard.press('Enter');
      await page.locator('#otp').waitFor();
      if (name === 'Code') {
        await page.clock.fastForward(31000);
        assert(await page.locator('#resend').isEnabled());
        await page.keyboard.type('042');
      } else {
        session = name === 'SessionRetry' ? null : { email: 'other@example.test' };
        await page.locator('#otp').fill('012345');
        await page.locator('#restart').waitFor();
      }
    }
  }
  if (process.argv.includes('--render')) {
    const dir = new URL('.tmp/design/cloud/auth/production/', root);
    await mkdir(dir, { recursive: true });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      for (const name of [
        'Playground',
        'Code',
        'MoreOptions',
        'SessionRetry',
        'AccountChanged',
        'ForgotPassword',
        'ResetPassword',
      ]) {
        await open(name);
        await page.evaluate(() => {
          document.activeElement.blur();
          window.scrollTo(0, 0);
        });
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
        await page.screenshot({ path: fileURLToPath(new URL(name + '-' + width + '.png', dir)), fullPage: true });
      }
    }
    session = null;
    checks = verifies = sends = 0;
    await page.setViewportSize({ width: 390, height: 844 });
  }
  async function send() {
    await open('Playground');
    await page.getByLabel('Email', { exact: true }).first().fill('alex@example.test');
    await page.locator('#send').click();
  }
  await send();
  const otp = page.getByLabel('6-digit code');
  await otp.waitFor();
  assert.equal(await page.getByRole('textbox', { name: '6-digit code' }).count(), 1);
  assert.equal(await otp.getAttribute('maxlength'), null);
  assert.equal(await otp.getAttribute('inputmode'), 'numeric');
  assert.equal(await otp.getAttribute('autocomplete'), 'one-time-code');
  await otp.fill('000000');
  await page.getByText('Invalid code.').waitFor();
  await otp.fill('012');
  assert(await page.locator('#verify').isDisabled());
  assert(await page.locator('#resend').isDisabled());
  await page.evaluate(() => {
    const observer = new BroadcastChannel('po-auth');
    window.notification = new Promise((resolve) => {
      observer.onmessage = (event) => {
        observer.close();
        resolve(event.data);
      };
    });
  });
  await otp
    .evaluate((input) => {
      input.value = '01 2-3456';
      input.dispatchEvent(new Event('input'));
      input.form.requestSubmit();
      return document.querySelector('main').inert;
    })
    .then((locked) => {
      assert(locked);
    });
  await page.locator('#retry').waitFor();
  assert.equal(verifies, 1);
  assert.equal(checks, 1);
  assert.equal(await page.evaluate(() => window.notification), 1);
  session = { userId: 'alex', email: 'alex@example.test' };
  await page.locator('#retry').click();
  await page.waitForURL(origin + '/');
  assert.equal(verifies, 1);
  assert.equal(checks, 2);
  session = null;
  await send();
  await otp.fill('012345');
  await page.locator('#retry').waitFor();
  assert.equal(verifies, 2);
  session = { email: 'different@example.test' };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText('Account changed').waitFor();
  assert.equal(page.url(), origin + '/auth/sign-in');
  await open('Code');
  const other = await context.newPage();
  await other.goto(origin + '/auth/sign-in');
  await other.evaluate(() => new BroadcastChannel('po-auth').postMessage(1));
  await page.getByText('Account changed').waitFor();
  await other.close();
  limit = { headers: { 'x-retry-after': '43' }, json: {} };
  await send();
  await page.getByText(/43 seconds/).waitFor();
  limit = { json: { code: 'EMAIL_SEND_LIMITED' } };
  await send();
  await page.getByText(/10 minutes/).waitFor();
  assert.equal(sends, 5);
  limit = { headers: { 'retry-after': '120' }, json: {} };
  await send();
  await page.getByText(/Too many emails requested/).waitFor();
  limit = null;
  session = { userId: 'other', email: 'alex@example.test' };
  await send();
  await otp.fill('012345');
  await page.getByText('Account changed').waitFor();
  await open('MoreOptions');
  await page.locator('#email').fill('alex@example.test');
  await page.locator('#password').fill('wrong-password');
  await page.locator('#submit').click();
  await page.getByText('Access denied.').waitFor();
  await open('ForgotPassword');
  await page.locator('#email').fill('alex@example.test');
  await page.locator('#submit').click();
  await page.getByRole('status').waitFor();
  assert.equal(requests.at(-1).body.redirectTo, '/api/auth/browser/reset-password');
  await open('ResetPassword');
  await page.locator('#password').fill('new-password');
  await page.locator('#submit').click();
  await page.waitForURL(origin + '/auth/sign-in?reset=1');
  assert.deepEqual(requests.at(-1), {
    path: '/api/auth/reset-password',
    body: { newPassword: 'new-password', token: 'fixture' },
  });
  session = null;
  await open('Playground');
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
  await page.locator('#address').fill('alex@example.test');
  await page.keyboard.press('Enter');
  await otp.waitFor();
  const resend = page.locator('#resend');
  await page.clock.runFor(29999);
  assert(await resend.isDisabled());
  await page.clock.runFor(1);
  assert(await resend.isEnabled());
  const invitation = '/api/owner/invitations/crew-1';
  let preview = 200,
    decision = 200;
  const posts = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const response =
      path === invitation
        ? pages.invitation('crew-1')
        : path === '/create'
          ? pages.org('create', [], '/')
          : path === '/choose'
            ? pages.org(
                'choose',
                [
                  { org: 'a', name: 'Crew', role: 'member' },
                  { org: 'b', name: 'Lab', role: 'owner' },
                ],
                '/',
              )
            : null;
    if (response) return route.fulfill({ body: await response.text(), headers: Object.fromEntries(response.headers) });
    if (path.endsWith('/get-invitation'))
      return route.fulfill({
        status: preview,
        json:
          preview === 200
            ? { inviterEmail: 'ada@example.test', email: 'alex@example.test', organizationName: 'Crew', role: 'member' }
            : {},
      });
    if (path.startsWith('/api/auth/organization/')) {
      posts.push({ path, body: request.postDataJSON() });
      return route.fulfill({ status: decision, json: { id: 'a' } });
    }
    return route.fallback();
  });
  await page.goto(origin + '/create');
  for (const link of [
    'https://other.test' + invitation,
    origin + '/api/auth/sign-out',
    invitation + '?next=/',
    'javascript:alert(1)',
    invitation + '%2Fbad',
  ]) {
    await page.fill('#invite-link', link);
    await page.getByText('Open team invitation').click();
    await page.getByText('Paste a team invitation link from this site.').waitFor();
  }
  await page.fill('#invite-link', origin + invitation);
  await page.getByText('Open team invitation').click();
  await page.getByText('ada@example.test invited alex@example.test to join Crew as member.').waitFor();
  assert.match(await page.innerText('#actions'), /does not add you to private sessions/);
  decision = 400;
  await page.evaluate(() => {
    document.querySelector('#accept').click();
    document.querySelector('#decline').click();
  });
  await page.getByText(/expired/).waitFor();
  assert(await page.isHidden('#actions'));
  assert.deepEqual(posts, [{ path: '/api/auth/organization/accept-invitation', body: { invitationId: 'crew-1' } }]);
  preview = 403;
  await page.goto(origin + invitation);
  await page.click('#switch');
  await page.waitForURL(origin + '/auth/sign-in?next=' + encodeURIComponent(invitation));
  preview = decision = 200;
  await page.goto(origin + invitation);
  await page.click('#decline');
  await page.getByText('You declined the invitation.').waitFor();
  assert.equal(posts.at(-1).path, '/api/auth/organization/reject-invitation');
  await page.goto(origin + invitation);
  await page.click('#accept');
  await page.waitForURL(origin + '/');
  await page.goto(origin + '/choose');
  await page.getByText('Use Lab').click();
  await page.waitForURL(origin + '/');
  assert.deepEqual(posts.at(-1), { path: '/api/auth/organization/set-active', body: { organizationId: 'b' } });
  await page.goto(origin + '/create');
  await page.fill('#name', 'Crew');
  await page.evaluate(() => {
    const form = document.querySelector('#create-form');
    form.requestSubmit();
    form.requestSubmit();
  });
  await page.waitForURL(origin + '/');
  assert.equal(posts.filter((post) => post.path.endsWith('/create')).length, 1);
  assert.deepEqual(errors, []);
  console.log('Production browser checks passed:', browser.version());
} finally {
  await browser.close();
  await vite.close();
}
