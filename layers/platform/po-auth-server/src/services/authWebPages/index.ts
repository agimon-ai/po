import { builtinTheme, DEFAULT_THEME, themeCssText } from '@agimon-ai/po-theme';

import { authLanguage } from '../authLocale';
import type { AuthLanguage } from '../authLocale/type';
import type { AuthWebRoutes, AuthOrgChoice, AuthSignInMethods } from './type';

const PO_NORD = builtinTheme('po-nord-dark') ?? DEFAULT_THEME;
/** Po Bloom by day and Po Nord by night, from the same tokens the web app uses. */
const THEME_STYLE = `${themeCssText(DEFAULT_THEME)}@media (prefers-color-scheme: dark){${themeCssText(PO_NORD)}}`;
/** The Bamboo Night art is a dark scene, so the page stays on Po Nord whatever the system prefers. */
const NIGHT_THEME_STYLE = themeCssText(PO_NORD);

// ponytail: IBM Plex Sans is used when installed; serving it needs same-origin font assets and a font-src rule.
const BASE_STYLE = `body{margin:0;min-height:100dvh;display:grid;place-items:center;font:16px/1.5 'IBM Plex Sans',ui-sans-serif,system-ui,sans-serif;background:var(--po-bg);color:var(--po-text)}
main{display:flex;flex-direction:column;gap:1rem;width:min(28rem,calc(100vw - 2rem));box-sizing:border-box;margin:1rem 0;padding:2rem;background:var(--po-panel);border:1px solid var(--po-border-soft);border-radius:1rem}
form{display:flex;flex-direction:column;gap:.75rem}
label{display:flex;flex-direction:column;gap:.35rem;color:var(--po-dim);font-size:.9rem}
input,select,button{min-width:0;font:inherit;padding:.75rem;border-radius:.6rem;border:1px solid var(--po-border)}input,select{background:var(--po-bg);color:var(--po-hi)}
input[aria-invalid=true]{border-color:var(--po-red)}
button{background:var(--po-selected);border-color:var(--po-selected);color:var(--po-on-selected);font-weight:650;cursor:pointer}button.secondary{background:transparent;border-color:var(--po-border);color:var(--po-hi)}
button.link{background:transparent;border-color:transparent;color:var(--po-green);text-decoration:underline;min-height:44px}
:focus-visible{outline:2px solid var(--po-green);outline-offset:2px}.actions{display:grid}.actions p:not(:empty){margin-bottom:.75rem}
button[data-provider]{display:flex;align-items:center;justify-content:center;gap:.625rem}button[data-provider] svg{flex:none}
.divider{display:flex;align-items:center;gap:.75rem;font-size:.9rem}.divider::before,.divider::after{content:'';height:1px;flex:1;background:var(--po-border-soft)}
h1,h2{margin:0;color:var(--po-hi)}h1{font-size:1.5rem}h2{font-size:1.1rem}p{margin:0;color:var(--po-dim);overflow-wrap:anywhere}a{color:var(--po-green)}[role=alert]{color:var(--po-red)}[role=status]{color:var(--po-green)}[hidden]{display:none!important}
.row{display:flex;gap:.5rem}.row>*{flex:1}
ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:.75rem}li{display:flex;align-items:center;justify-content:space-between;gap:.75rem}
li>div{min-width:0;overflow-wrap:anywhere}li button{padding:.4rem .75rem;min-height:44px}.muted{color:var(--po-dim);font-size:.9rem}button:disabled{opacity:.6;cursor:progress}
#code{text-align:center;font:600 1.5rem/1.5 ui-monospace,monospace;letter-spacing:.12em}
a.link{display:inline-flex;align-items:center;min-height:44px}`;

/** The Bamboo Night corner layout, kept static so sign-in does not need the web app. */
const BAMBOO_NIGHT_STYLE = `
body{isolation:isolate;background-color:#14161a}
.bamboo-night{position:fixed;inset:0;z-index:-1;container-type:size;pointer-events:none;overflow:hidden;background-color:inherit}
.bamboo-night img{position:absolute;display:block}
.bamboo-night .grain{inset:0;width:100%;height:100%;object-fit:cover;opacity:.5;mix-blend-mode:overlay}
.bamboo-night .moon{top:0;left:0;height:53.226%;max-width:calc(100% - 87.601cqh);object-fit:contain;object-position:top left}
.bamboo-night .stream{bottom:0;left:0;height:46.774%;max-width:calc(100% - 76.310cqh);object-fit:contain;object-position:bottom left}
.bamboo-night .panda{bottom:0;right:0;height:100%;aspect-ratio:869 / 992}
.bamboo-night::after{content:'';position:absolute;inset:0;background:radial-gradient(ellipse max(19rem, 26vw) 48% at 50% 46%, #14161a 30%, transparent 100%)}
@media(max-width:42rem){
  .bamboo-night .moon{height:auto;width:min(16rem,70%);max-width:none}
  .bamboo-night .stream{display:none}
  .bamboo-night .panda{height:auto;width:min(20rem,76%)}
  .bamboo-night::after{background:linear-gradient(180deg,transparent 3%, #14161a 24% 70%, transparent 95%)}
}
@media(max-width:42rem) and (min-height:44rem){body{box-sizing:border-box;padding-bottom:5rem}}
`;
const OTP_STYLE = `section{display:grid;gap:.75rem}summary{cursor:pointer;line-height:44px;color:var(--po-green)}
#error:empty,#status:empty{display:none}#otp{box-sizing:border-box;width:100%;height:3.5rem;font:600 1.45rem monospace;letter-spacing:calc(100cqi / 6 - 1ch);padding:0 0 0 calc(100cqi / 12 - .5ch);background:repeating-linear-gradient(90deg,var(--po-bg) 0 calc(100% / 6 - 1px),var(--po-border) calc(100% / 6 - 1px) calc(100% / 6))}
#challenge label{container-type:inline-size}#challenge{min-width:0}button:disabled{cursor:not-allowed}`;
const BAMBOO_NIGHT_LAYERS = { grain: 'grain', moon: 'top-left', stream: 'bottom-left', panda: 'right' } as const;
const feedback = '<p id="status" role="status"></p><p id="error" role="alert"></p>';
const providerMarks = {
  google: `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 48 48"><path fill="#4285F4" d="M43.61 24.46c0-1.36-.12-2.66-.35-3.91H24v7.4h11a9.41 9.41 0 0 1-4.08 6.18v5.14h6.62c3.85-3.55 6.07-8.77 6.07-14.81Z"/><path fill="#34A853" d="M24 44c5.51 0 10.13-1.83 13.51-4.94l-6.62-5.14c-1.83 1.23-4.17 1.96-6.89 1.96-5.33 0-9.85-3.6-11.47-8.44H5.71v5.3A20 20 0 0 0 24 44Z"/><path fill="#FBBC05" d="M12.53 27.44a12 12 0 0 1 0-6.88v-5.3H5.71a20 20 0 0 0 0 17.48l6.82-5.3Z"/><path fill="#EA4335" d="M24 12.12c2.99 0 5.68 1.03 7.79 3.05l5.84-5.84C34.12 6.05 29.51 4 24 4A20 20 0 0 0 5.71 15.26l6.82 5.3c1.62-4.84 6.14-8.44 11.47-8.44Z"/></svg>`,
  github: `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.043-1.61-4.043-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.834 2.809 1.304 3.495.997.108-.775.418-1.305.76-1.605-2.665-.3-5.466-1.334-5.466-5.931 0-1.31.47-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.51 11.51 0 0 1 12 6.097c1.02.005 2.045.137 3.003.404 2.291-1.552 3.297-1.23 3.297-1.23.655 1.652.243 2.873.119 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.804 5.628-5.475 5.921.43.372.823 1.103.823 2.222 0 1.606-.014 2.9-.014 3.293 0 .322.216.694.825.576C20.565 22.092 24 17.598 24 12.297c0-6.627-5.373-12-12-12Z"/></svg>`,
  microsoft: `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 21 21"><path fill="#f25022" d="M1 1h9v9H1z"/><path fill="#7fba00" d="M11 1h9v9h-9z"/><path fill="#00a4ef" d="M1 11h9v9H1z"/><path fill="#ffb900" d="M11 11h9v9h-9z"/></svg>`,
  apple: `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>`,
};
const PROVIDER_NAMES = { google: 'Google', microsoft: 'Microsoft', apple: 'Apple', github: 'GitHub' } as const;
/** The panda from packages/cli/po-cli/assets/logo.svg, without the wordmark. */
const poMark = `<svg aria-hidden="true" width="48" height="48" viewBox="36 44 440 440" xmlns="http://www.w3.org/2000/svg">
<circle cx="256" cy="264" r="220" fill="#1d704c"/>
<path d="M409 130q-37-5-43-34 32-1 43 34Zm1 0q-3-36 24-48 10 32-24 48Z" fill="#81cca3"/>
<ellipse cx="256" cy="445" rx="147" ry="16" fill="#14271d" opacity=".3"/>
<g stroke="#14271d" stroke-width="12" stroke-linecap="round" stroke-linejoin="round">
<ellipse cx="256" cy="333" rx="126" ry="125" fill="#14271d"/>
<ellipse cx="256" cy="336" rx="89" ry="96" fill="#f5f3e9"/>
<path d="M161 238q-50 22-55 67-4 32 28 34 37-5 62-63Z" fill="#14271d"/>
<path d="M351 238q47 18 53 60 4 27-23 30-36 0-66-52Z" fill="#14271d"/>
<ellipse cx="150" cy="423" rx="62" ry="37" transform="rotate(-12 150 423)" fill="#14271d"/>
<ellipse cx="362" cy="423" rx="62" ry="37" transform="rotate(12 362 423)" fill="#14271d"/>
<g transform="translate(56 20) scale(.78)">
<circle cx="165" cy="124" r="42" fill="#14271d"/><circle cx="347" cy="124" r="42" fill="#14271d"/>
<path d="M256 108c-75 0-132 47-132 120 0 70 55 121 132 121s132-51 132-121c0-73-57-120-132-120Z" fill="#f5f3e9"/>
<ellipse cx="205" cy="222" rx="31" ry="40" transform="rotate(18 205 222)" fill="#14271d" stroke="none"/>
<ellipse cx="307" cy="222" rx="31" ry="40" transform="rotate(-18 307 222)" fill="#14271d" stroke="none"/>
<path d="M193 220h24c-1 15-23 15-24 0m102 0h24c-1 15-23 15-24 0" fill="#f5f3e9"/>
<circle cx="205" cy="225" r="4" fill="#14271d" stroke="none"/><circle cx="307" cy="225" r="4" fill="#14271d" stroke="none"/>
<path d="M243 259q13-8 26 0l-13 12Z" fill="#14271d" stroke-width="7"/>
<path d="M256 271v10m-17 0q20 16 42-4" fill="none" stroke-width="7"/>
</g></g></svg>`;
/**
 * Element lookup, status and error lines, busy buttons, and readable request failures, shared by every page script.
 * Known Better Auth codes become plain sentences; anything else shows the server's message, never raw HTML or JSON.
 */
const helpers = (language: AuthLanguage, routes: AuthWebRoutes) => {
  const t = language.t;
  const codes = {
    INVALID_EMAIL_OR_PASSWORD: t(
      'auth.error.credentials',
      'That email and password do not match. Check them and try again.',
    ),
    USER_ALREADY_EXISTS: t('auth.error.exists', 'An account with that email already exists. Sign in instead.'),
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: t(
      'auth.error.exists',
      'An account with that email already exists. Sign in instead.',
    ),
    PASSWORD_TOO_SHORT: t('auth.error.passwordShort', 'Use a password of at least 8 characters.'),
    PASSWORD_TOO_LONG: t('auth.error.passwordLong', 'That password is too long. Use a shorter one.'),
    INVALID_EMAIL: t('auth.error.email', 'Enter a valid email address.'),
    EMAIL_SEND_LIMITED: t('auth.otp.inbox', 'This email can receive 3 messages in 10 minutes. Try again later.'),
    TOO_MANY: t('auth.error.tooMany', 'Too many tries. Wait a minute, then try again.'),
  };
  return `const $=(id)=>document.getElementById(id);const status=$('status');const error=$('error');
const format=(text,vars)=>text.replace(/\\{(\\w+)\\}/g,(whole,key)=>Object.hasOwn(vars,key)?String(vars[key]):whole);
const roles=JSON.parse(${literal(JSON.stringify({ owner: t('auth.role.owner', 'owner'), admin: t('auth.role.admin', 'admin'), member: t('auth.role.member', 'member') }))});
const roleName=(role)=>Object.hasOwn(roles,role)?roles[role]:role;
const say=(message,isError)=>{status.textContent=isError?'':message;error.textContent=isError?message:'';};
const codes=JSON.parse(${literal(JSON.stringify(codes))});const unreachable=${literal(t('auth.request.unreachable', 'Po could not be reached. Check your connection, then try again.'))};
const failed=async(response)=>{let body;try{body=JSON.parse(await response.text())}catch{body=undefined}
const code=body&&typeof body.code==='string'?body.code:'';if(response.status===429)return code==='EMAIL_SEND_LIMITED'?codes.EMAIL_SEND_LIMITED:codes.TOO_MANY; if(Object.hasOwn(codes,code))return codes[code];
return body&&typeof body.message==='string'&&body.message?body.message:format(${literal(t('auth.request.failed', 'Request failed ({status})'))},{status:response.status})};
const run=async(button,work)=>{if(button){button.disabled=true;button.ariaBusy='true';}let leaving=false;try{leaving=(await work())===true}catch{say(unreachable,true)}finally{if(button&&!leaving){button.disabled=false;button.ariaBusy='false';}}};
const signOut=async(then)=>{const response=await fetch(${literal(routes.ownerSession)},{method:'DELETE',headers:{[${literal(routes.csrfHeader)}]:'1'}});
if(!response.ok){say(${literal(t('auth.account.switchFailed', 'Po could not sign you out. Try again.'))},true);return false;}location.replace(then);return true;};`;
};
// A team decision excludes competing actions and repeated submissions until it fails.
const teamDecision = `let busy=false;
const decide=(button,work)=>{if(busy)return;busy=true;
void run(button,async()=>{let done=false;try{done=await work()===true;return done;}finally{busy=done;}});};`;
/** A value embedded in a page script as a JS string literal that cannot close the script element. */
const literal = (value: string) => JSON.stringify(value).replace(/</g, '\\u003c');
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );

/** Server-rendered, nonce-locked pages a signed-out or settings-only browser can load without the web bundle. */
export class AuthWebPages {
  constructor(
    private readonly routes: AuthWebRoutes,
    private readonly nonce: () => string = randomNonce,
    private readonly language: AuthLanguage = authLanguage(),
  ) {}

  twoFactor(next = '/'): Response {
    const t = this.language.t;
    const title = t('auth.mfa.title', 'Verify your sign-in');
    return this.#page(
      title,
      `<main><h1>${escapeHtml(title)}</h1>
<form id="factor"><label>${escapeHtml(t('auth.mfa.code', 'Authenticator code or backup code'))}<input id="factor-code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="128" required></label>
<div class="actions">${feedback}<button id="submit" type="submit">${escapeHtml(t('auth.otp.verify', 'Verify code'))}</button></div></form></main>`,
      `${helpers(this.language, this.routes)}
const destination=${literal(next)};
$('factor').onsubmit=(e)=>{e.preventDefault();void run($('submit'),async()=>{
  const code=$('factor-code').value.trim();
  const method=/^[0-9]{6}$/.test(code)?'verify-totp':'verify-backup-code';
  const response=await fetch(${literal(this.routes.authBase + '/two-factor/')}+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code})});
  if(!response.ok){say(await failed(response),true);$('factor-code').select();return;}
  location.replace(destination);return true;
});};`,
    );
  }

  security(email: string): Response {
    const t = this.language.t;
    const title = t('auth.mfa.settings', 'Two-step verification');
    return this.#page(
      title,
      `<main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(t('auth.account.signedInAs', 'Signed in as {email}', { email }))}</p>
<form id="manage" hidden>
<label id="password-field" hidden>${escapeHtml(t('auth.signIn.password', 'Password'))}<input id="password" type="password" autocomplete="current-password"></label>
<p id="hint">${escapeHtml(t('auth.mfa.hint', 'Use an authenticator app when you sign in. Turning this on signs you out of other sessions.'))}</p>
<button id="enable" value="enable">${escapeHtml(t('auth.mfa.enable', 'Set up authenticator'))}</button>
<button id="rotate" value="generate-backup-codes" hidden>${escapeHtml(t('auth.mfa.replace', 'Replace backup codes'))}</button>
<button class="secondary" id="disable" value="disable" hidden>${escapeHtml(t('auth.mfa.disable', 'Turn off two-step verification'))}</button>
</form>
<form id="activate" hidden>
<label>${escapeHtml(t('auth.mfa.secret', 'Enter this setup key in your authenticator app.'))}<input id="key" readonly autocomplete="off"></label>
<label>${escapeHtml(t('auth.otp.code', '6-digit code'))}<input id="authenticator" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required></label>
<button id="verify">${escapeHtml(t('auth.otp.verify', 'Verify code'))}</button></form>
<section id="save" hidden><h2 tabindex="-1" id="saved-title">${escapeHtml(t('auth.mfa.save', 'Save your backup codes'))}</h2>
<p>${escapeHtml(t('auth.mfa.backup', 'Keep these codes somewhere safe. Each works once for account sign-in only. They cannot replace a device recovery code.'))}</p>
<pre id="backups"></pre></section>${feedback}<a href="/">${escapeHtml(t('auth.mfa.home', 'Back to Po'))}</a></main>`,
      `${helpers(this.language, this.routes)}${teamDecision}
const base=${literal(this.routes.authBase)};
const read=async path=>{const response=await fetch(base+path,{cache:'no-store'});if(!response.ok)throw Error();return response.json()};
const post=async(path,body)=>{
  const response=await fetch(base+'/two-factor/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok){say(await failed(response),true);return;}return response.json();
};
let backups=[];
const showCodes=()=>{$('activate').hidden=$('manage').hidden=true;$('key').value=$('authenticator').value='';$('backups').textContent=backups.join('\\n');backups=[];$('save').hidden=false;$('saved-title').focus()};
addEventListener('pagehide',()=>{backups=[];$('backups').textContent='';$('key').value=$('password').value=$('authenticator').value=''});
addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
void run(null,async()=>{
  const session=await read('/get-session');
  if(!session||session.user.email!==${literal(email)}){location.reload();return;}
  const accounts=await read('/list-accounts');
  const password=accounts.some(account=>account.providerId==='credential');
  $('password-field').hidden=!password;$('password').required=password;
  const enabled=!!session.user.twoFactorEnabled;
  $('enable').hidden=enabled;$('rotate').hidden=$('disable').hidden=!enabled;
  if(enabled)$('hint').textContent=${literal(t('auth.mfa.enabled', 'Two-step verification is on. Replacing backup codes invalidates all previous codes.'))};
  $('manage').hidden=false;
});
$('manage').onsubmit=e=>{e.preventDefault();const button=e.submitter;if(!button)return;
  const method=button.value;
  if(method!=='enable'&&!confirm(button.textContent+'?'))return;
  decide(button,async()=>{say('',false);
    const password=$('password').value;$('password').value='';
    const result=await post(method,password?{password}:{});if(!result)return;
    if(method==='disable'){location.reload();return true;}
    backups=result.backupCodes;
    if(method==='generate-backup-codes'){showCodes();return;}
    $('key').value=new URL(result.totpURI).searchParams.get('secret');$('manage').hidden=true;$('activate').hidden=false;$('key').focus();$('key').select();
  });
};
$('activate').onsubmit=e=>{e.preventDefault();decide($('verify'),async()=>{say('',false);
  if(await post('verify-totp',{code:$('authenticator').value}))showCodes();else $('authenticator').select();
})};`,
    );
  }
  /**
   * Email and password with sign-up, magic link, and each social provider only when the server has its credentials.
   * `next` is where a signed-in browser goes; the gateway only passes its own invitation pages.
   */
  signIn(methods: AuthSignInMethods, next = '/', bambooAssets?: string): Response {
    const t = this.language.t;
    const { authBase, signIn } = this.routes;
    const { emailPassword, magicLink, emailOtp } = methods;
    const socialButtons = (['google', 'microsoft', 'apple', 'github'] as const)
      .filter((provider) => methods[provider])
      .map(
        (provider) =>
          `<button type="button" class="secondary" data-provider="${provider}">${providerMarks[provider]}${escapeHtml(t('auth.signIn.provider', 'Continue with {provider}', { provider: PROVIDER_NAMES[provider] }))}</button>`,
      )
      .join('');
    const emailForm =
      emailPassword || magicLink
        ? `<form id="email-form">
<label>${escapeHtml(t('auth.signIn.email', 'Email'))}<input id="email" name="email" type="email" autocomplete="email" required></label>
${
  emailPassword
    ? `<label id="name-field" hidden>${escapeHtml(t('auth.signIn.name', 'Name'))}<input id="name" autocomplete="name"></label>
<label>${escapeHtml(t('auth.signIn.password', 'Password'))}<input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required aria-describedby="password-hint"></label>
<p id="password-hint" class="muted" hidden>${escapeHtml(t('auth.signIn.passwordHint', 'Use at least 8 characters.'))}</p>`
    : ''
}
<div class="actions">${emailOtp ? '' : feedback}<button type="submit" id="submit">${escapeHtml(emailPassword ? t('auth.signIn.submit', 'Sign in') : t('auth.signIn.sendLink', 'Email me a link'))}</button></div>
${emailPassword && magicLink ? `<button type="button" class="link" id="send-link">${escapeHtml(t('auth.signIn.sendLinkInstead', 'Email me a sign-in link instead'))}</button>` : ''}
${emailPassword && methods.signUp !== false ? `<button type="button" class="link" id="mode">${escapeHtml(t('auth.signIn.create', 'Create an account'))}</button>` : ''}
${emailPassword && methods.passwordReset && this.routes.forgotPassword ? `<a class="link" id="forgot" href="${escapeHtml(this.routes.forgotPassword)}">${escapeHtml(t('auth.signIn.forgot', 'Forgot your password?'))}</a>` : ''}
</form>`
        : '';
    const start = emailOtp
      ? `<section id="start">
<form id="request"><label>${escapeHtml(t('auth.signIn.email', 'Email'))}<input type="email" id="address" autocomplete="email" required></label>
<button id="send">${escapeHtml(t('auth.otp.send', 'Email me a code'))}</button></form>
<p class="muted">${escapeHtml(t('auth.otp.new', 'New to Po? Enter the code to create your account.'))}</p>
</section>
<form id="challenge" hidden>
<p id="sent"></p>
<label>${escapeHtml(t('auth.otp.code', '6-digit code'))}<input id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required aria-describedby="sent"></label>
<button id="verify" disabled>${escapeHtml(t('auth.otp.verify', 'Verify code'))}</button>
<button type="button" class="secondary" id="resend">${escapeHtml(t('auth.otp.resend', 'Resend code'))}</button>
<button type="button" class="link" id="change">${escapeHtml(t('auth.otp.change', 'Use another email'))}</button>
</form>
${feedback}
<button id="retry" hidden>${escapeHtml(t('auth.otp.retry', 'Check session again'))}</button>
<button id="restart" class="link" hidden>${escapeHtml(t('auth.otp.restart', 'Start over'))}</button>
<section id="alternatives">`
      : '';
    const options =
      emailOtp && emailForm
        ? `<details id="more"><summary>${escapeHtml(t('auth.otp.more', 'More options'))}</summary>${emailForm}</details>`
        : emailForm;
    return this.#page(
      t('auth.signIn.title', 'Sign in to Po'),
      `<main><h1 id="heading">${escapeHtml(t('auth.signIn.title', 'Sign in to Po'))}</h1>${start}
${socialButtons}${socialButtons && emailForm ? `<p class="divider">${escapeHtml(t('auth.signIn.or', 'or'))}</p>` : ''}
${options || (emailOtp ? '' : feedback)}${emailOtp ? '</section>' : ''}
<a href="/api/auth/browser/security">${escapeHtml(t('auth.mfa.settings', 'Two-step verification'))}</a></main>`,
      `${helpers(this.language, this.routes)}let signUp=false;const next=${literal(next)};
const back=${literal(signIn)}+(next==='/'?'':'?next='+encodeURIComponent(next));const tagged=(extra)=>back+(back.includes('?')?'&':'?')+extra;
const post=(path,body)=>fetch(${literal(authBase)}+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const callbackErrors=JSON.parse(${literal(JSON.stringify(this.#callbackErrors()))});
const originErrors=JSON.parse(${literal(JSON.stringify(this.#originErrors()))});
const callbackError=(code,from)=>{if(from==='verify'&&(code==='token_expired'||code==='invalid_token'))return originErrors.verify;
if(Object.hasOwn(callbackErrors,code))return callbackErrors[code];return Object.hasOwn(originErrors,from)?originErrors[from]:originErrors.link;};
const params=new URLSearchParams(location.search);const callbackCode=(params.get('error')||'').toLowerCase();
if(callbackCode)say(callbackError(callbackCode,params.get('from')),true);else if(params.get('verified'))say(${literal(t('auth.signIn.verified', 'Email confirmed. Sign in to continue.'))},false);
else if(params.get('reset'))say(${literal(t('auth.reset.done', 'Password changed. Sign in with your new password.'))},false);
const emailField=$('email');const password=$('password');
$('mode')?.addEventListener('click',()=>{signUp=!signUp;$('name-field').hidden=!signUp;$('password-hint').hidden=!signUp;if($('send-link'))$('send-link').hidden=signUp;
password.autocomplete=signUp?'new-password':'current-password';
$('heading').textContent=signUp?${literal(t('auth.signIn.createTitle', 'Create your Po account'))}:${literal(t('auth.signIn.title', 'Sign in to Po'))};
$('submit').textContent=signUp?${literal(t('auth.signIn.createSubmit', 'Create account'))}:${literal(t('auth.signIn.submit', 'Sign in'))};$('mode').textContent=signUp?${literal(t('auth.signIn.existing', 'I already have an account'))}:${literal(t('auth.signIn.create', 'Create an account'))};if($('forgot'))$('forgot').hidden=signUp;say('',false);});
password?.addEventListener('input',()=>password.setAttribute('aria-invalid',String(password.value.length>0&&!password.checkValidity())));
const sendLink=async()=>{if(!emailField.reportValidity())return;say('',false);const email=emailField.value.trim();
const response=await post('/sign-in/magic-link',{email,callbackURL:next,errorCallbackURL:tagged('from=link')});
if(!response.ok){say(await failed(response),true);return;}say(format(${literal(t('auth.signIn.linkSent', 'Check {email} for a sign-in link. It expires in 5 minutes.'))},{email}),false);};
$('send-link')?.addEventListener('click',()=>void run($('send-link'),sendLink));
$('email-form')?.addEventListener('submit',(event)=>{event.preventDefault();void run($('submit'),async()=>{if(!password){await sendLink();return;}say('',false);const email=emailField.value.trim();
if(signUp){const response=await post('/sign-up/email',{email,password:password.value,name:$('name').value.trim()||email.split('@')[0],callbackURL:tagged('verified=1&from=verify')});
if(!response.ok){say(await failed(response),true);return;}say(format(${literal(t('auth.signIn.confirmEmail', 'Check {email} for a link to confirm your email, then sign in.'))},{email}),false);return;}
const response=await post('/sign-in/email',{email,password:password.value});
if(!response.ok){say(await failed(response),true);return;}const result=await response.json();location.replace(result.twoFactorRedirect?'/api/auth/browser/two-factor?next='+encodeURIComponent(next):next);return true;});});
for(const button of document.querySelectorAll('[data-provider]'))button.addEventListener('click',()=>void run(button,async()=>{say('',false);
const response=await post('/sign-in/social',{provider:button.dataset.provider,callbackURL:next,errorCallbackURL:tagged('from=social')});
const body=response.ok?await response.json():undefined;if(body&&body.url){location.assign(body.url);return true;}say(response.ok?${literal(t('auth.signIn.failed', 'Sign-in could not start.'))}:await failed(response),true);}));
${emailOtp ? this.#otpScript() : ''}`,
      bambooAssets,
      emailOtp ? OTP_STYLE : undefined,
    );
  }

  #otpScript() {
    const t = this.language.t;
    return `
const address=$('address'), otp=$('otp'), challenge=$('challenge');
let channel;
try{channel=new BroadcastChannel('po-auth')}catch{/* Focus checks still work when channels are unavailable. */}
let busy=false, consumed=false, paused=false, expected='', verifiedId='', limitedEmail='', until=0, clock, revision=0;
const sync=()=>{
  const seconds=Math.max(0,Math.ceil((until-Date.now())/1000));
  $('resend').textContent=seconds?format(${literal(t('auth.otp.wait', 'Resend in {seconds}s'))},{seconds}):${literal(t('auth.otp.resend', 'Resend code'))};
  $('resend').disabled=busy||seconds>0;
  $('send').disabled=busy||seconds>0&&(!limitedEmail||limitedEmail===address.value.trim().toLowerCase());
  $('verify').disabled=busy||otp.value.length!==6;
  if(!seconds)clearInterval(clock);
};
const show=(step)=>{
  $('start').hidden=$('alternatives').hidden=step!=='email';
  challenge.hidden=step!=='code';
  $('retry').hidden=step!=='retry';
  $('restart').hidden=step!=='retry'&&step!=='conflict';
  $('heading').textContent=({email:${literal(t('auth.signIn.title', 'Sign in to Po'))},code:${literal(t('auth.otp.check', 'Check your email'))},retry:${literal(t('auth.otp.verified', 'Code verified'))},conflict:${literal(t('auth.otp.changed', 'Account changed'))}})[step];
  $('sent').textContent=format(${literal(t('auth.otp.sent', 'Enter the code sent to {email}.'))},{email:expected});
  if(step==='conflict'){paused=true;say(${literal(t('auth.otp.conflict', 'Another account is signed in. Start over to choose the right account.'))},true);}
  if(step==='retry')say(${literal(t('auth.otp.pending', 'We could not confirm your session. Check again without entering another code.'))},true);
};
const lock=async(work)=>{
  if(busy||paused)return;
  busy=true; revision++;say('',false);
  const main=document.querySelector('main');main.inert=true;main.ariaBusy='true';
  sync();
  try{await work()}catch{if(consumed)show('retry');else say(unreachable,true)}finally{
    busy=false;main.inert=false;main.ariaBusy='false';sync();
    if(!challenge.hidden)otp.focus();else if(!$('retry').hidden)$('retry').focus();else if(paused)$('restart').focus();
  }
};
async function check(required){
  const id=++revision;
  const response=await fetch(${literal(this.routes.authBase + '/bootstrap')},{cache:'no-store'});
  if(!response.ok)throw Error();
  const {session}=await response.json();
  if(id!==revision||paused)return;
  if(!session){if(required)show('retry');return;}
  if(!expected||session.email?.trim().toLowerCase()!==expected||(verifiedId&&session.userId!==verifiedId)){show('conflict');return;}
  location.replace(next);
}
const refresh=()=>{if(!busy&&!paused&&expected)void check(false).catch(()=>{});};
window.addEventListener('focus',refresh);
if(channel)channel.onmessage=refresh;
address.oninput=sync;
const cooldown=(seconds,email)=>{limitedEmail=email;until=Date.now()+seconds*1000;clearInterval(clock);clock=setInterval(sync,1000);sync()};
const send=()=>{
  if(consumed||busy)return;
  const email=address.value.trim().toLowerCase();
  if(Date.now()<until&&(!limitedEmail||limitedEmail===email))return;
  void lock(async()=>{
    const response=await post('/email-otp/send-verification-otp',{email,type:'sign-in'});
    if(response.status===429){
      const wait=Number(response.headers.get('x-retry-after'));
      const network=Number.isInteger(wait)&&wait>0&&wait<=60;
      if(!network&&(await response.json().catch(()=>null))?.code!=='EMAIL_SEND_LIMITED'){say(${literal(t('auth.email.sendLimited', 'Too many emails requested. Try again later.'))},true);return;}
      cooldown(network?wait:600,network?'':email);
      say(network?format(${literal(t('auth.otp.network', 'This network can request 3 codes per minute. Try again in {seconds} seconds.'))},{seconds:wait}):codes.EMAIL_SEND_LIMITED,true);return;
    }
    if(!response.ok){say(await failed(response),true);return;}
    expected=email;otp.value='';cooldown(30,email);show('code');
  });
};
$('request').onsubmit=(e)=>{e.preventDefault();send()};
$('resend').onclick=send;
$('change').onclick=()=>{if(busy)return;revision++;expected='';say('',false);show('email');address.focus()};
$('restart').onclick=()=>location.replace(back);
$('retry').onclick=()=>void lock(()=>check(true));
challenge.onsubmit=(e)=>{
  e.preventDefault();if(consumed||challenge.hidden||otp.value.length!==6)return;
  void lock(async()=>{
    const response=await post('/sign-in/email-otp',{email:expected,otp:otp.value});
    if(!response.ok){say(await failed(response),true);otp.select();return;}
    const result=await response.json();
    if(result?.twoFactorRedirect){location.replace('/api/auth/browser/two-factor?next='+encodeURIComponent(next));return;}
    consumed=true;otp.value='';verifiedId=result?.user?.id;channel?.postMessage(1);await check(true);
  });
};
otp.oninput=()=>{otp.value=otp.value.replace(/[^0-9]/g,'').slice(0,6);sync();if(otp.value.length===6)challenge.requestSubmit()};
const more=$('more');
if(more)more.ontoggle=()=>{
  $('start').hidden=more.open;
  if(more.open)emailField.value=address.value;
  else{address.value=emailField.value;sync();if(signUp)$('mode').click();}
};
`;
  }

  /** Accept or decline one invitation. better-auth only shows it to the person it was sent to. */
  invitation(id: string): Response {
    const t = this.language.t;
    const { authBase, signIn } = this.routes;
    return this.#page(
      t('auth.invitation.title', 'Join a team on Po'),
      `<main><h1>${escapeHtml(t('auth.invitation.title', 'Join a team on Po'))}</h1><p id="summary">${escapeHtml(t('auth.invitation.checking', 'Checking your invitation.'))}</p>
<div class="row" id="actions" hidden><p>${escapeHtml(t('auth.invitation.access', 'Joining gives you access to Cloud content shared with this team. It does not add you to private sessions or give you access to anyone’s Mac.'))}</p><button type="button" id="accept">${escapeHtml(t('auth.invitation.accept', 'Accept'))}</button><button type="button" class="secondary" id="decline">${escapeHtml(t('auth.invitation.decline', 'Decline'))}</button></div>
<button type="button" class="link" id="switch" hidden>${escapeHtml(t('auth.invitation.switch', 'Sign in with a different email'))}</button>
<p id="status" role="status"></p><p id="error" role="alert"></p></main>`,
      `${helpers(this.language, this.routes)}${teamDecision}const id=${literal(id)};
const post=(path,body)=>fetch('${authBase}/organization/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const login='${signIn}?next='+encodeURIComponent(location.pathname);
const failure=async(response)=>{
if(response.status===401){location.replace(login);return;}
if(response.status===403){$('actions').hidden=true;$('summary').textContent=${literal(t('auth.invitation.wrongAccount', 'Sign in with the verified email address that received this invitation.'))};$('switch').hidden=false;return;}
if(response.status===400||response.status===404||response.status===410){$('actions').hidden=true;$('summary').textContent=${literal(t('auth.invitation.expired', 'This invitation has expired, was cancelled, or was already used.'))};return;}
say(await failed(response),true);};
(async()=>{const response=await fetch('${authBase}/organization/get-invitation?id='+encodeURIComponent(id));
if(!response.ok){$('summary').textContent='';await failure(response);return;}
const invite=await response.json();$('summary').textContent=format(${literal(t('auth.invitation.summary', '{email} invited {recipient} to join {team} as {role}.'))},{email:invite.inviterEmail,recipient:invite.email,team:invite.organizationName,role:roleName(invite.role)});$('actions').hidden=false;})().catch(()=>{$('summary').textContent=unreachable;});
for(const action of ['accept','decline'])$(action).addEventListener('click',()=>decide($(action),async()=>{
if($('actions').hidden)return;say('',false);const response=await post(action==='accept'?'accept-invitation':'reject-invitation',{invitationId:id});
if(!response.ok)return failure(response);
$('actions').hidden=true;if(action==='accept')location.replace('/');else $('summary').textContent=${literal(t('auth.invitation.declined', 'You declined the invitation.'))};return true;}));
$('switch').addEventListener('click',()=>decide($('switch'),()=>signOut(login)));`,
    );
  }

  /**
   * Asks for a reset email. The answer is the same whether or not the address has an account, so the page never
   * tells a stranger who signs in here. The emailed link lands on `resetPassword` with its token.
   */
  forgotPassword(): Response {
    const t = this.language.t;
    const { authBase, signIn, resetPassword } = this.routes;
    return this.#page(
      t('auth.forgot.title', 'Reset your password'),
      `<main><h1>${escapeHtml(t('auth.forgot.title', 'Reset your password'))}</h1>
<p>${escapeHtml(t('auth.forgot.hint', 'Enter the email you sign in with. Po sends a link to choose a new password.'))}</p>
<form id="forgot-form">
<label>${escapeHtml(t('auth.signIn.email', 'Email'))}<input id="email" type="email" autocomplete="email" maxlength="254" required></label>
<div class="actions">${feedback}<button type="submit" id="submit">${escapeHtml(t('auth.forgot.submit', 'Email me a reset link'))}</button></div>
</form>
<a class="link" href="${escapeHtml(signIn)}">${escapeHtml(t('auth.forgot.back', 'Back to sign in'))}</a></main>`,
      `${helpers(this.language, this.routes)}
$('forgot-form').addEventListener('submit',(event)=>{event.preventDefault();void run($('submit'),async()=>{say('',false);const email=$('email').value.trim();
const response=await fetch(${literal(authBase)}+'/request-password-reset',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,redirectTo:${literal(resetPassword ?? signIn)}})});
if(!response.ok){say(await failed(response),true);return;}say(format(${literal(t('auth.forgot.sent', 'If {email} has a Po account, a reset link is on its way. It expires in 1 hour.'))},{email}),false);});});`,
    );
  }

  /**
   * Chooses a new password from an emailed link. Better Auth sends the link here with `?token=`, or `?error=` when the
   * token is unknown or expired. The token leaves the address bar at once, and an expired link offers a new one.
   */
  resetPassword(): Response {
    const t = this.language.t;
    const { authBase, signIn, forgotPassword } = this.routes;
    return this.#page(
      t('auth.reset.title', 'Choose a new password'),
      `<main><h1>${escapeHtml(t('auth.reset.title', 'Choose a new password'))}</h1>
<form id="reset-form">
<label>${escapeHtml(t('auth.reset.password', 'New password'))}<input id="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required aria-describedby="password-hint"></label>
<p id="password-hint" class="muted">${escapeHtml(t('auth.reset.hint', 'Use at least 8 characters. A longer phrase is stronger than a short, complex word.'))}</p>
<div class="actions"><button type="submit" id="submit">${escapeHtml(t('auth.reset.submit', 'Save new password'))}</button></div>
</form>
${feedback}
<a class="link" id="again" href="${escapeHtml(forgotPassword ?? signIn)}" hidden>${escapeHtml(t('auth.reset.again', 'Email me a new link'))}</a></main>`,
      `${helpers(this.language, this.routes)}const params=new URLSearchParams(location.search);const token=params.get('token')||'';history.replaceState(null,'',location.pathname);
const expired=()=>{say(${literal(t('auth.reset.expired', 'This reset link has expired or was already used. Ask for a new one.'))},true);$('reset-form').hidden=true;$('again').hidden=false;};
if(!token||params.get('error'))expired();
const password=$('password');password.addEventListener('input',()=>password.setAttribute('aria-invalid',String(password.value.length>0&&!password.checkValidity())));
$('reset-form').addEventListener('submit',(event)=>{event.preventDefault();void run($('submit'),async()=>{say('',false);
const response=await fetch(${literal(authBase)}+'/reset-password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({newPassword:password.value,token})});
if(!response.ok){let code='';try{code=(await response.clone().json()).code||''}catch{code=''}if(code==='INVALID_TOKEN'){expired();return;}say(await failed(response),true);return;}
location.replace(${literal(signIn)}+'?reset=1');return true;});});`,
    );
  }

  /**
   * The owner's first account on a host that cannot send mail, opened from the one-time link the server prints. The
   * token stays in the URL fragment, so it never reaches a log or a referrer. The account starts confirmed, then the
   * page signs in with the new password and goes on to name the team.
   */
  owner(createPath: string, next: string): Response {
    const t = this.language.t;
    const { authBase } = this.routes;
    return this.#page(
      t('auth.owner.title', 'Create the owner account'),
      `<main><h1>${escapeHtml(t('auth.owner.title', 'Create the owner account'))}</h1>
<p>${escapeHtml(t('auth.owner.hint', 'This Po cannot send email yet, so its first account is made here. You sign in with this email and password.'))}</p>
<form id="owner-form">
<label>${escapeHtml(t('auth.signIn.email', 'Email'))}<input id="email" type="email" autocomplete="email" maxlength="254" required></label>
<label>${escapeHtml(t('auth.signIn.name', 'Name'))}<input id="name" autocomplete="name" maxlength="64"></label>
<label>${escapeHtml(t('auth.signIn.password', 'Password'))}<input id="password" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
<div class="actions">${feedback}<button type="submit" id="submit">${escapeHtml(t('auth.signIn.createSubmit', 'Create account'))}</button></div>
</form></main>`,
      `${helpers(this.language, this.routes)}const token=location.hash.slice(1);history.replaceState(null,'',location.pathname);
const used=${literal(t('auth.owner.linkUsed', 'This link has expired or was already used. Restart Po to print a new one, or sign in if the account exists.'))};
if(!/^[0-9a-f]{64}$/.test(token)){say(used,true);$('submit').disabled=true;}
const post=(path,body)=>fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
$('owner-form').addEventListener('submit',(event)=>{event.preventDefault();void run($('submit'),async()=>{say('',false);const email=$('email').value.trim();const password=$('password').value;
const created=await post(${literal(createPath)},{token,email,name:$('name').value.trim(),password});
if(created.status===410){say(used,true);$('submit').disabled=true;return true;}if(!created.ok){say(await failed(created),true);return;}
const response=await post(${literal(authBase)}+'/sign-in/email',{email,password});if(!response.ok){say(await failed(response),true);return;}
const result=await response.json();location.replace(result.twoFactorRedirect?'/api/auth/browser/two-factor?next='+encodeURIComponent(${literal(next)}):${literal(next)});return true;});});`,
    );
  }
  /**
   * A signed-in person's first team, or which of their teams this browser uses. Teams are better-auth organizations;
   * the person names a new one and owns it. Afterwards the page goes on to `next`, a path on this site.
   */
  org(mode: 'create' | 'choose', orgs: AuthOrgChoice[], next: string, email?: string): Response {
    const t = this.language.t;
    const { authBase, signIn } = this.routes;
    const invitations = this.routes.invitations;
    const openInvitation = invitations
      ? `<form id="invite-form"><label>${escapeHtml(t('auth.invitation.link', 'Team invitation link'))}<input id="invite-link" autocomplete="off" required></label>
<button type="submit" class="secondary">${escapeHtml(t('auth.invitation.open', 'Open team invitation'))}</button></form>`
      : '';
    const body =
      mode === 'create'
        ? `<h1>${escapeHtml(t('auth.team.createTitle', 'Name your team'))}</h1><p>${escapeHtml(t('auth.team.createHint', 'Po keeps your sessions and settings in a team. You can invite people to it later.'))}</p>
<form id="create-form"><label>${escapeHtml(t('auth.team.name', 'Team name'))}<input id="name" autocomplete="organization" maxlength="64" required></label>
<button type="submit">${escapeHtml(t('auth.team.create', 'Create team'))}</button></form>${openInvitation}`
        : `<h1>${escapeHtml(t('auth.team.chooseTitle', 'Choose a team'))}</h1><p>${escapeHtml(t('auth.team.chooseHint', 'You belong to more than one team. Choose the one to use here. You can switch teams later from your account.'))}</p>
<ul id="orgs"></ul>`;
    return this.#page(
      mode === 'create' ? t('auth.team.createTitle', 'Name your team') : t('auth.team.chooseTitle', 'Choose a team'),
      `<main>${body}
${email ? `<p class="muted">${escapeHtml(t('auth.account.signedInAs', 'Signed in as {email}', { email }))}</p>` : ''}
<a href="/api/auth/browser/security">${escapeHtml(t('auth.mfa.settings', 'Two-step verification'))}</a>
<button type="button" class="link" id="switch">${escapeHtml(t('auth.account.switch', 'Use a different account'))}</button>
<p id="status" role="status"></p><p id="error" role="alert"></p></main>`,
      `${helpers(this.language, this.routes)}${teamDecision}const next=${literal(next)};const orgs=JSON.parse(${literal(JSON.stringify(orgs))});
const post=(path,body)=>fetch('${authBase}/organization/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const use=async(id)=>{const response=await post('set-active',{organizationId:id});if(!response.ok){say(await failed(response),true);return;}location.replace(next);return true;};
$('invite-form')?.addEventListener('submit',(event)=>{event.preventDefault();if(busy)return;
const prefix=${literal(invitations ?? '')};let link;
try{link=new URL($('invite-link').value.trim(),location.origin);}catch{}
if(!link||link.origin!==location.origin||link.username||link.password||link.search||link.hash||!link.pathname.startsWith(prefix)||!/^[A-Za-z0-9_-]{1,128}$/.test(link.pathname.slice(prefix.length))){say(${literal(t('auth.invitation.invalid', 'Paste a team invitation link from this site.'))},true);return;}
busy=true;location.assign(link.pathname);});
const form=$('create-form');if(form)form.addEventListener('submit',(event)=>{event.preventDefault();decide(form.querySelector('button'),async()=>{say('',false);const name=$('name').value.trim();if(!name)return;
const random=Array.from(crypto.getRandomValues(new Uint8Array(4)),(byte)=>byte.toString(16).padStart(2,'0')).join('');
const slug=(name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,40)||'team')+'-'+random;
const response=await post('create',{name,slug});if(!response.ok){say(await failed(response),true);return;}return use((await response.json()).id);});});
const list=$('orgs');if(list)list.replaceChildren(...orgs.map((entry)=>{const li=document.createElement('li');const text=document.createElement('div');text.textContent=entry.name;
const role=document.createElement('div');role.className='muted';role.textContent=roleName(entry.role);text.append(role);const button=document.createElement('button');button.type='button';button.className='secondary';
button.textContent=format(${literal(t('auth.team.use', 'Use {team}'))},{team:entry.name});button.addEventListener('click',()=>decide(button,()=>{say('',false);return use(entry.org);}));li.append(text,button);return li;}));
$('switch').addEventListener('click',()=>decide($('switch'),()=>signOut('${signIn}')));`,
    );
  }

  /**
   * Allow or deny one device code: a Po host signing in, or a computer linking to the private relay. Claiming the code
   * ties it to this person, so only they can answer it, and nothing is granted before Allow. The code is shown so the
   * person can check it matches the device's. A person in several teams chooses the one the device uses; the device
   * never takes the browser's own team. A relay link becomes a relay membership, never a session. The copy names no
   * product: the same `po-desktop` client serves every Po host, and a relay label names the computer when it has one.
   */
  device(userCode: string, email: string, teams?: { orgs: AuthOrgChoice[]; active: string | null }): Response {
    const t = this.language.t;
    const { authBase, signIn } = this.routes;
    const picker = (teams?.orgs.length ?? 0) > 1;
    return this.#page(
      t('auth.device.title', 'Allow this Po host?'),
      `<main><h1 id="title">${escapeHtml(t('auth.device.title', 'Allow this Po host?'))}</h1>
<p><span id="intro">${escapeHtml(t('auth.device.intro', 'A Po host wants to use your Po account'))}</span> <strong id="who"></strong>. ${escapeHtml(t('auth.device.checkCode', 'Check that it shows this code.'))}</p>
<label>${escapeHtml(t('auth.device.code', 'Code'))}<input id="code" autocomplete="off" spellcheck="false" inputmode="text" autocapitalize="characters" maxlength="16"></label>
${picker ? `<label><span id="org-label">${escapeHtml(t('auth.device.team', 'Team for this Po host'))}</span><select id="org"></select></label>` : ''}
<p id="scope" class="muted"></p>
<div class="row" id="actions"><button type="button" id="allow">${escapeHtml(t('auth.device.allow', 'Allow'))}</button><button type="button" class="secondary" id="deny">${escapeHtml(t('auth.device.deny', 'Deny'))}</button></div>
<button type="button" class="link" id="switch">${escapeHtml(t('auth.account.switch', 'Use a different account'))}</button>
<p id="status" role="status"></p><p id="error" role="alert"></p></main>`,
      `${helpers(this.language, this.routes)}$('who').textContent=${literal(email)};const teams=JSON.parse(${literal(JSON.stringify(teams ?? null))});const picker=teams&&teams.orgs.length>1?$('org'):null;
if(picker)picker.replaceChildren(...teams.orgs.map((entry)=>{const option=document.createElement('option');option.value=entry.org;option.textContent=entry.name;option.selected=entry.org===teams.active;return option;}));
const scope=()=>{const only=teams&&(teams.orgs.find((entry)=>entry.org===teams.active)||teams.orgs[0]);const team=picker?picker.options[picker.selectedIndex]?.textContent:only?.name;
$('scope').textContent=team?format(${literal(t('auth.device.scope', 'Allow lets it act as you in {team}. You can sign it out later on that device.'))},{team}):${literal(t('auth.device.scopeNoTeam', 'Allow lets it act as you. You can sign it out later on that device.'))};};
scope();picker?.addEventListener('change',scope);
const shown=(code)=>{const clean=code.replace(/[^A-Za-z0-9]/g,'').toUpperCase();return clean.length===8?clean.slice(0,4)+'-'+clean.slice(4):clean;};
$('code').value=shown(${literal(userCode)});
const host={allowed:${literal(t('auth.device.allowed', 'Signed in. Go back to the Po host. You can close this tab.'))},denied:${literal(t('auth.device.denied', 'Denied. The Po host stays signed out. You can close this tab.'))}};
const computer={allowed:${literal(t('auth.device.relayAllowed', 'Linked. Go back to the computer and check the approval there. You can close this tab.'))},denied:${literal(t('auth.device.relayDenied', 'Denied. The computer stays unlinked. You can close this tab.'))}};
const expired=${literal(t('auth.device.codeExpired', 'That code has expired or was already used. Start again on the device that showed it.'))};
const post=(path,code)=>fetch('${authBase}/device/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userCode:code})});
const claims=new Map();
const claim=(code)=>{if(!claims.has(code))claims.set(code,fetch('${authBase}/device?user_code='+encodeURIComponent(code)).then(async(response)=>({ok:response.ok,status:response.status,body:response.ok?await response.json():undefined})).catch(()=>({ok:false,status:0})).then((result)=>{if(!result.ok)claims.delete(code);return result;}));return claims.get(code);};
const relay=(label)=>{document.title=format(${literal(t('auth.device.relayTitle', 'Allow Po on {computer}?'))},{computer:label});$('title').textContent=document.title;
$('intro').textContent=format(${literal(t('auth.device.relayIntro', '{label} wants to link to the private relay with your Po account'))},{label});if(picker)$('org-label').textContent=${literal(t('auth.device.relayTeam', 'Team for this computer'))};};
const initialCode=$('code').value;
if(initialCode)(async()=>{const claimed=await claim(initialCode);if($('code').value!==initialCode||$('actions').hidden)return;
if(claimed.ok){if(typeof claimed.body.relay_label==='string')relay(claimed.body.relay_label);return;}
if(claimed.status!==0&&claimed.status!==429){say(expired,true);$('allow').disabled=true;}})();
$('code').addEventListener('input',()=>{$('allow').disabled=false;say('',false);});
const answer=async(path)=>{say('',false);const code=$('code').value;const claimed=await claim(code);
if(claimed.status===429){say(${literal(t('auth.device.tooManyTries', 'Too many tries from this network. Wait a minute, then try again.'))},true);return;}
if(claimed.status===0){say(unreachable,true);return;}
if(!claimed.ok){say(expired,true);return;}
const device=typeof claimed.body.relay_label==='string'?computer:host;
if(path==='approve'&&picker){const chosen=await fetch('${authBase}/device/organization',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({userCode:code,organizationId:picker.value})});
if(!chosen.ok){say(await failed(chosen),true);return;}}
const response=await post(path,code);if(!response.ok){say(await failed(response),true);return;}
const title=$('title');title.textContent=path==='approve'?device.allowed:device.denied;document.title=title.textContent;title.classList.add('complete');title.tabIndex=-1;
$('intro').closest('p').hidden=true;$('code').closest('label').hidden=true;$('scope').hidden=true;if(picker)picker.closest('label').hidden=true;
$('actions').hidden=true;$('switch').hidden=true;title.focus();return true;};
$('allow').addEventListener('click',()=>void run($('allow'),()=>answer('approve')));
$('deny').addEventListener('click',()=>void run($('deny'),()=>answer('deny')));
$('switch').addEventListener('click',()=>void run($('switch'),()=>signOut('${signIn}?next='+encodeURIComponent(location.pathname+'?user_code='+encodeURIComponent($('code').value)))));`,
    );
  }

  /** Sentences for the `?error=` codes Better Auth and OAuth providers send back to a callback page, in lower case. */
  #callbackErrors(): Record<string, string> {
    const t = this.language.t;
    const linked = t(
      'auth.callback.linked',
      'That email already uses another way to sign in. Sign in the way you did before.',
    );
    const noEmail = t(
      'auth.callback.noEmail',
      'That provider did not share a confirmed email. Try another way to sign in.',
    );
    const restart = t('auth.callback.restart', 'Sign-in took too long or started in another tab. Try again.');
    return {
      token_expired: t('auth.callback.expired', 'That link has expired. Request a new one.'),
      invalid_token: t('auth.signIn.linkExpired', 'That link did not work. It may have expired. Request a new one.'),
      access_denied: t(
        'auth.callback.denied',
        'Sign-in was cancelled before it finished. Try again when you are ready.',
      ),
      state_mismatch: restart,
      please_restart_the_process: restart,
      account_not_linked: linked,
      unable_to_link_account: linked,
      account_already_linked_to_different_user: linked,
      email_does_not_match: linked,
      email_not_verified: noEmail,
      email_not_found: noEmail,
      new_user_signup_disabled: t(
        'auth.callback.signupClosed',
        'This Po does not take new accounts. Ask its owner for an invitation.',
      ),
    };
  }

  /** The fallback for an unknown code depends on which step sent the person back: a provider, a link, or a confirmation. */
  #originErrors(): Record<'social' | 'link' | 'verify', string> {
    const t = this.language.t;
    return {
      social: t('auth.callback.social', 'Sign-in with that provider did not finish. Try again.'),
      link: t('auth.signIn.linkExpired', 'That link did not work. It may have expired. Request a new one.'),
      verify: t('auth.callback.verify', 'That confirmation link did not work. Sign in and Po will send a new one.'),
    };
  }

  #page(title: string, body: string, script: string, bambooAssets?: string, extraStyle = ''): Response {
    const nonce = this.nonce();
    const hasBamboo = bambooAssets?.startsWith('/') === true && !bambooAssets.startsWith('//');
    const art = hasBamboo
      ? `<div class="bamboo-night" aria-hidden="true">${Object.entries(BAMBOO_NIGHT_LAYERS)
          .map(([kind, file]) => `<img class="${kind}" src="${escapeHtml(bambooAssets)}/night-${file}.webp" alt="">`)
          .join('')}</div>`
      : '';
    const html = `<!doctype html><html lang="${escapeHtml(this.language.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${escapeHtml(title)}</title><style nonce="${nonce}">${hasBamboo ? NIGHT_THEME_STYLE : THEME_STYLE}${BASE_STYLE}${hasBamboo ? BAMBOO_NIGHT_STYLE : ''}${extraStyle}</style></head>
<body>${art}${body.replace('<main>', `<main>${poMark}`)}<script nonce="${nonce}">${script}</script></body></html>`;
    return new Response(html, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'${hasBamboo ? "; img-src 'self'" : ''}`,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
  }
}

function randomNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}
