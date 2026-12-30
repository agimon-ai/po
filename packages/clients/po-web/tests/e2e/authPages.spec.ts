import { existsSync } from 'node:fs';

import { expect, type Page, test } from '@playwright/test';

const entry = new URL('../../../../../layers/platform/po-auth-server/dist/index.mjs', import.meta.url);
const origin = 'https://po-auth.test';
const routes = {
  authBase: '/api/auth',
  signIn: '/auth/sign-in',
  ownerSession: '/api/owner/session',
  csrfHeader: 'x-po-csrf',
  forgotPassword: '/api/auth/browser/forgot-password',
  resetPassword: '/api/auth/browser/reset-password',
};
const methods = { emailPassword: true, magicLink: true, google: true, github: true };
const email = 'signed-in@example.com';

async function authPages() {
  if (!existsSync(entry))
    throw new Error('Build @agimon-ai/po-auth-server before running the auth page browser tests.');
  const { AuthWebPages } = (await import(entry.href)) as {
    AuthWebPages: new (paths: typeof routes) => {
      signIn(options: typeof methods & { passwordReset?: boolean }, next?: string, bambooAssets?: string): Response;
      device(code: string, address: string): Response;
      org(mode: 'create', teams: [], next: string, address: string): Response;
      forgotPassword(): Response;
      resetPassword(): Response;
    };
  };
  return new AuthWebPages(routes);
}

async function show(page: Page, path: string, response: Response) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      document.documentElement.dataset.cspViolation = event.violatedDirective;
    });
  });
  const body = await response.text();
  await page.route(`${origin}${path}`, (route) =>
    route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body }),
  );
  await page.goto(`${origin}${path}`);
  return errors;
}

for (const emailPassword of [true, false]) {
  for (const magicLink of [true, false]) {
    test(`renders configured methods: password=${emailPassword}, email link=${magicLink}`, async ({ page }) => {
      const pages = await authPages();
      const errors = await show(page, routes.signIn, pages.signIn({ ...methods, emailPassword, magicLink }));
      const emailCount = Number(emailPassword || magicLink);
      await expect(page.locator('input[type="email"]')).toHaveCount(emailCount);
      await expect(page.locator('input[type="password"]')).toHaveCount(Number(emailPassword));
      await expect(page.locator('#mode')).toHaveCount(Number(emailPassword));
      await expect(page.getByRole('button', { name: /Email me a/ })).toHaveCount(Number(magicLink));
      await expect(page.locator('main > svg')).toBeVisible();
      await expect(page.locator('button[data-provider] svg')).toHaveCount(2);
      await expect(page.locator('.divider')).toHaveCount(emailCount);
      await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');
      expect(errors).toEqual([]);
    });
  }
}

for (const password of ['', 'abc']) {
  test(`email links ignore ${password ? 'short' : 'empty'} passwords without bypassing email validation`, async ({
    page,
  }) => {
    const pages = await authPages();
    const posts: string[] = [];
    await page.route(`${origin}${routes.authBase}/sign-in/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      posts.push(path);
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toEqual({
        email,
        callbackURL: '/',
        errorCallbackURL: `${routes.signIn}?from=link`,
      });
      await route.fulfill({ json: {} });
    });
    const errors = await show(page, routes.signIn, pages.signIn(methods));
    const emailField = page.getByRole('textbox', { name: 'Email' });
    const passwordField = page.getByLabel('Password');
    const sendLink = page.getByRole('button', { name: 'Email me a sign-in link instead' });
    if (password) await passwordField.pressSequentially(password);
    for (const value of ['', 'not-an-email']) {
      await emailField.fill(value);
      await sendLink.click();
      await expect(emailField).toBeFocused();
    }
    await emailField.fill(email);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(passwordField).toBeFocused();
    await sendLink.click();
    await expect(page.getByRole('status')).toContainText(`Check ${email} for a sign-in link.`);
    expect(posts).toEqual([`${routes.authBase}/sign-in/magic-link`]);
    expect(errors).toEqual([]);
  });
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 320, height: 568 },
]) {
  test(`Bamboo Night keeps the sign-in form usable at ${viewport.width} × ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route(`${origin}/sign-in-art/*`, (route) => {
      const file = new URL(route.request().url()).pathname.split('/').at(-1);
      if (viewport.width === 320) return route.abort();
      return route.fulfill({
        contentType: 'image/webp',
        path: new URL(
          `../../../../../layers/ui/po-backdrop-bamboo/src/extensions/(frontend)/fill/_lib/assets/${file}`,
          import.meta.url,
        ).pathname,
      });
    });
    await page.route(`${origin}${routes.authBase}/sign-in/magic-link`, (route) => route.fulfill({ json: {} }));
    const errors = await show(
      page,
      routes.signIn,
      (await authPages()).signIn({ ...methods, google: false, github: false }, '/', '/sign-in-art'),
    );
    const panda = page.locator('.bamboo-night .panda');
    expect(await panda.evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(viewport.width !== 320);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    const emailField = page.getByLabel('Email');
    await page.keyboard.press('Tab');
    await expect(emailField).toBeFocused();
    await emailField.fill(email);
    await page.locator('#send-link').click();
    await expect(page.getByRole('status')).toContainText(`Check ${email} for a sign-in link.`);
    await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');
    expect(errors).toEqual([]);
  });
}

for (const relay of [false, true]) {
  for (const allow of [false, true]) {
    test(`${allow ? 'allows' : 'denies'} ${relay ? 'relay linking' : 'desktop sign-in'} after confirmation`, async ({
      page,
    }) => {
      const pages = await authPages();
      const path = '/device';
      await page.route(`${origin}${routes.authBase}/device?user_code=*`, (route) =>
        route.fulfill({ json: relay ? { relay_label: 'Studio Mac' } : {} }),
      );
      let attempts = 0;
      await page.route(`${origin}${routes.authBase}/device/${allow ? 'approve' : 'deny'}`, async (route) => {
        expect(route.request().postDataJSON()).toEqual({ userCode: 'WDJB-MJHT' });
        if (++attempts === 1) await route.fulfill({ status: 409, json: { message: 'Please try again.' } });
        else await route.fulfill({ json: {} });
      });
      const errors = await show(page, path, pages.device('WDJBMJHT', email));
      const heading = page.getByRole('heading', { level: 1 });
      const prompt = relay ? 'Allow Po on Studio Mac?' : 'Allow this Po host?';
      await expect(heading).toHaveText(prompt);
      await expect(page.getByRole('textbox', { name: 'Code' })).toHaveValue('WDJB-MJHT');
      const answer = page.getByRole('button', { name: allow ? 'Allow' : 'Deny' });
      await answer.click();
      await expect(page.getByRole('alert')).toHaveText('Please try again.');
      await expect(heading).toHaveText(prompt);
      await answer.click();
      const outcome = relay
        ? allow
          ? /^Linked\./
          : /^Denied\. The computer stays unlinked\./
        : allow
          ? /^Signed in\. Go back to the Po host\./
          : /^Denied\. The Po host stays signed out\./;
      await expect(heading).toHaveText(outcome);
      await expect(page).toHaveTitle(outcome);
      await expect(heading).toBeFocused();
      await expect(page.locator('#code')).toBeHidden();
      await expect(answer).toBeHidden();
      expect(errors).toEqual([]);
    });
  }
}

test('switch account waits for sign-out with the existing CSRF header', async ({ page }) => {
  const pages = await authPages();
  await page.route(`${origin}${routes.signIn}`, (route) => route.fulfill({ body: 'Signed out' }));
  await show(page, '/team', pages.org('create', [], '/', email));
  await expect(page.getByText(`Signed in as ${email}`)).toBeVisible();
  const deleted = page.waitForRequest(`${origin}${routes.ownerSession}`);
  let finishSignOut!: () => void;
  const release = new Promise<void>((resolve) => {
    finishSignOut = resolve;
  });
  await page.route(`${origin}${routes.ownerSession}`, async (route) => {
    await release;
    await route.fulfill({ status: 204 });
  });
  try {
    await page.getByRole('button', { name: 'Use a different account' }).click();
    const request = await deleted;
    expect(request.method()).toBe('DELETE');
    expect(request.headers()[routes.csrfHeader]).toBe('1');
    await expect(page).toHaveURL(`${origin}/team`);
  } finally {
    finishSignOut();
  }
  await expect(page).toHaveURL(`${origin}${routes.signIn}`);
});

for (const [colorScheme, viewport] of [
  ['light', { width: 1440, height: 900 }],
  ['dark', { width: 1440, height: 900 }],
  ['light', { width: 390, height: 844 }],
] as const) {
  test(`resets a password from sign-in in ${colorScheme} at ${viewport.width}px`, async ({ page }, testInfo) => {
    const pages = await authPages();
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme });
    const capture = (name: string) =>
      page.screenshot({ path: testInfo.outputPath(`${name}-${colorScheme}-${viewport.width}.png`), fullPage: true });

    let errors = await show(page, routes.signIn, pages.signIn({ ...methods, passwordReset: true }));
    await expect(page.getByRole('link', { name: 'Forgot your password?' })).toHaveAttribute(
      'href',
      routes.forgotPassword,
    );

    await page.route(`${origin}${routes.authBase}/request-password-reset`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({ email, redirectTo: routes.resetPassword });
      await route.fulfill({ json: { status: true } });
    });
    errors = errors.concat(await show(page, routes.forgotPassword, pages.forgotPassword()));
    await page.getByLabel('Email').fill(email);
    await page.getByRole('button', { name: 'Email me a reset link' }).click();
    await expect(page.getByRole('status')).toContainText(`If ${email} has a Po account`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    await capture('forgot-sent');

    // The emailed link brings a token; it leaves the address bar before anything else happens.
    await page.route(`${origin}${routes.authBase}/reset-password`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({ newPassword: 'a-longer-phrase', token: 'abc' });
      await route.fulfill({ json: { status: true } });
    });
    await page.route(`${origin}${routes.signIn}?reset=1`, (route) => route.fulfill({ body: 'Signed out' }));
    errors = errors.concat(await show(page, `${routes.resetPassword}?token=abc`, pages.resetPassword()));
    await expect(page).toHaveURL(`${origin}${routes.resetPassword}`);
    await capture('reset');
    await page.getByLabel('New password').fill('a-longer-phrase');
    await page.getByRole('button', { name: 'Save new password' }).click();
    await expect(page).toHaveURL(`${origin}${routes.signIn}?reset=1`);

    errors = errors.concat(await show(page, `${routes.resetPassword}?error=INVALID_TOKEN`, pages.resetPassword()));
    await expect(page.getByRole('alert')).toHaveText(
      'This reset link has expired or was already used. Ask for a new one.',
    );
    await expect(page.getByLabel('New password')).toBeHidden();
    await expect(page.getByRole('link', { name: 'Email me a new link' })).toHaveAttribute(
      'href',
      routes.forgotPassword,
    );
    await capture('reset-expired');
    await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');
    expect(errors).toEqual([]);
  });
}
