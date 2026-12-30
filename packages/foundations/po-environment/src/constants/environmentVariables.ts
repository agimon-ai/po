// Compare case-insensitively even on Unix: a profile may also launch commands on Windows.
const protectedNames = new Set([
  '__PROTO__',
  'PROTOTYPE',
  'CONSTRUCTOR',
  '_',
  'PATH',
  'PATHEXT',
  'HOME',
  'USER',
  'LOGNAME',
  'USERPROFILE',
  'SHELL',
  'PWD',
  'OLDPWD',
  'CDPATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TMPDIR',
  'TMP',
  'TEMP',
  'APPDATA',
  'LOCALAPPDATA',
  'ENV',
  'IFS',
  'SHELLOPTS',
  'ZDOTDIR',
  'FPATH',
  'PS0',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PROMPT_COMMAND',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'LOCPATH',
  'NLSPATH',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'RUBYOPT',
  'RUBYLIB',
  'OPENSSL_CONF',
  'OPENSSL_MODULES',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
]);
const protectedPrefix =
  /^(PO_|PI_|LD_|DYLD_|NODE_|DENO_|BUN_|BASH|GIT_|SSH_|XDG_|PYTHON|PERL|LUA_|NPM_CONFIG_|YARN_|ZSH_|RMUX_)/u;
const credential = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?)(?:_|$)/u;

/** Shared by the editor and host. Values are ordinary command inputs, not protected credentials. */
export function variableNameIssue(name: string): 'invalid' | 'reserved' | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)) return 'invalid';
  const key = name.toUpperCase();
  if (key !== 'NODE_ENV' && (protectedNames.has(key) || protectedPrefix.test(key) || credential.test(key)))
    return 'reserved';
  return undefined;
}
