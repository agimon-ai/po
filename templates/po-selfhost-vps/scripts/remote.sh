#!/bin/sh
# Runs on the VPS as root. scripts/deploy.mjs sends it over SSH stdin: `sh -s -- <mode>`.
#
# Modes: install | uninstall | preflight | ownership
#   ownership  only the "is this host ours" check; needs neither root nor Linux (used by the tests)
#   preflight  host requirements plus ownership; changes nothing
#
# Layout (root-owned unless noted):
#   $APP_ROOT/releases/<versions>/   one npm install per release, read-only to the service user
#   $APP_ROOT/current                symlink to the active release
#   $STATE_ROOT/installation         marker: which installation owns this host
#   $STATE_ROOT/home, workspace      owned by the service user; these hold all Po data
# Exit codes: 1 failure, 20 refused (host holds something this starter does not own), 30 not ready.

set -eu
umask 022

MODE=${1:-install}

INSTALL_ID=${PO_SELFHOST_INSTALL_ID:?PO_SELFHOST_INSTALL_ID is required}
SVC_USER=${PO_SELFHOST_USER:-po-agent}
PO_VERSION=${PO_SELFHOST_PO_VERSION:-}
WEB_VERSION=${PO_SELFHOST_WEB_VERSION:-}
WEB_PORT=${PO_SELFHOST_WEB_PORT:-7533}
HEADLESS_PORT=${PO_SELFHOST_HEADLESS_PORT:-7534}
PURGE=${PO_SELFHOST_PURGE:-0}

# Test seams. deploy.mjs never sends these, so a real run always uses the defaults.
APP_ROOT=${PO_SELFHOST_APP_ROOT:-/opt/po-selfhost}
STATE_ROOT=${PO_SELFHOST_STATE_ROOT:-/var/lib/po-selfhost}
BIN_ROOT=${PO_SELFHOST_BIN_ROOT:-/usr/local/bin}
UNIT_NAME=po-selfhost.service
UNIT_PATH=${PO_SELFHOST_UNIT_PATH:-/etc/systemd/system/$UNIT_NAME}

MARKER=$STATE_ROOT/installation
ACTIVATED=$STATE_ROOT/activated
READY_SECONDS=${PO_SELFHOST_READY_SECONDS:-240}

log() { printf 'po-selfhost: %s\n' "$*"; }
die() { printf 'po-selfhost: %s\n' "$1" >&2; exit "${2:-1}"; }
refuse() { printf 'po-selfhost: refusing to continue: %s\n' "$1" >&2; exit 20; }

valid() { printf '%s' "$2" | grep -Eq "$1" || die "invalid value for $3: '$2'"; }
valid '^[A-Za-z0-9-]{8,64}$' "$INSTALL_ID" PO_SELFHOST_INSTALL_ID
valid '^[a-z_][a-z0-9_-]{0,30}$' "$SVC_USER" PO_SELFHOST_USER
valid '^[0-9]{4,5}$' "$WEB_PORT" PO_SELFHOST_WEB_PORT
valid '^[0-9]{4,5}$' "$HEADLESS_PORT" PO_SELFHOST_HEADLESS_PORT
[ "$SVC_USER" != root ] || die "the service user must not be root"

# rm -rf is only ever pointed at these, so keep them absolute and at least two levels deep.
for p in "$APP_ROOT" "$STATE_ROOT" "$UNIT_PATH"; do
  case $p in /?*/?*) ;; *) die "unsafe path '$p'" ;; esac
done

non_empty_dir() { [ -d "$1" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]; }

# Proves this host is empty of Po, or already belongs to this installation id and service user.
ownership_check() {
  if [ -f "$MARKER" ]; then
    have_id=$(sed -n 's/^id=//p' "$MARKER" | sed -n 1p)
    have_user=$(sed -n 's/^user=//p' "$MARKER" | sed -n 1p)
    [ "$have_id" = "$INSTALL_ID" ] || refuse "this host belongs to installation '$have_id', not '$INSTALL_ID'"
    [ "$have_user" = "$SVC_USER" ] || refuse "this installation runs as '$have_user', not '$SVC_USER'"
    return 0
  fi
  if [ "${1:-}" = require ]; then
    refuse "no installation marker at $MARKER, so nothing here belongs to this starter"
  fi
  if [ -e "$UNIT_PATH" ]; then refuse "$UNIT_PATH exists and was not created by this starter"; fi
  if non_empty_dir "$APP_ROOT"; then refuse "$APP_ROOT exists and was not created by this starter"; fi
  if non_empty_dir "$STATE_ROOT"; then refuse "$STATE_ROOT exists and was not created by this starter"; fi
  if id -u "$SVC_USER" >/dev/null 2>&1; then refuse "user '$SVC_USER' already exists"; fi
}

node_ok() {
  "$NODE_BIN" -e '
    const [major, minor, patch] = process.versions.node.split(".").map(Number);
    process.exit(major > 24 || (major === 24 && (minor > 11 || (minor === 11 && patch >= 1))) ? 0 : 1);
  '
}

host_checks() {
  [ "$(uname -s)" = Linux ] || die "this starter supports Linux hosts only"
  [ "$(id -u)" = 0 ] || die "must run as root: log in as root, or as a user with passwordless sudo"
  [ -d /run/systemd/system ] || die "systemd is not running on this host"
  for tool in systemctl useradd userdel runuser node npm install ln mv cmp; do
    command -v "$tool" >/dev/null 2>&1 || die "missing required command: $tool"
  done
  NODE_BIN=$(command -v node)
  NODE_DIR=$(dirname "$NODE_BIN")
  node_ok || die "Node.js 24.11.1 or newer is required, found $("$NODE_BIN" --version) at $NODE_BIN"
}

as_user() {
  runuser -u "$SVC_USER" -- env HOME="$STATE_ROOT/home" PATH="$RUN_PATH" "$@"
}

in_workspace() {
  as_user sh -c 'cd "$1" && shift && exec "$@"' sh "$STATE_ROOT/workspace" "$@"
}

ensure_marker() {
  mkdir -p "$STATE_ROOT"
  [ -f "$MARKER" ] && return 0
  printf 'id=%s\nuser=%s\nlayout=1\n' "$INSTALL_ID" "$SVC_USER" >"$MARKER.new"
  mv -f "$MARKER.new" "$MARKER"
}

ensure_user_and_dirs() {
  if ! id -u "$SVC_USER" >/dev/null 2>&1; then
    nologin=$(command -v nologin || echo /usr/sbin/nologin)
    useradd --system --user-group --home-dir "$STATE_ROOT/home" --no-create-home --shell "$nologin" "$SVC_USER"
    log "created user $SVC_USER (no sudo, no login shell)"
  fi
  install -d -m 0755 "$APP_ROOT" "$APP_ROOT/releases"
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$STATE_ROOT/home" "$STATE_ROOT/workspace"
}

install_release() {
  if [ -f "$REL/.complete" ]; then
    log "release already installed: $REL"
    return 0
  fi
  rm -rf "$REL.tmp" "$REL"
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0755 "$REL.tmp"
  log "installing @agimon-ai/po-cli@$PO_VERSION and @agimon-ai/po-web@$WEB_VERSION"
  as_user npm install --prefix "$REL.tmp" --no-audit --no-fund --no-update-notifier \
    "@agimon-ai/po-cli@$PO_VERSION" "@agimon-ai/po-web@$WEB_VERSION"
  as_user "$REL.tmp/node_modules/.bin/po-web" --version >/dev/null ||
    die "the installed po-web does not run as $SVC_USER (is Node at $NODE_BIN readable by that user?)"
  touch "$REL.tmp/.complete"
  # Installed by the unprivileged user, then frozen: the service cannot rewrite its own code.
  chown -R root:root "$REL.tmp"
  chmod -R go-w "$REL.tmp"
  mv "$REL.tmp" "$REL"
}

write_unit() {
  cat >"$UNIT_PATH.new" <<UNIT
[Unit]
Description=Po web console and headless host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$STATE_ROOT/workspace
Environment=HOME=$STATE_ROOT/home
Environment=PATH=$RUN_PATH
Environment=PO_IMMUTABLE_INSTALL=1
ExecStart=$APP_ROOT/current/node_modules/.bin/po-web --host 127.0.0.1 --port $WEB_PORT --headless-port $HEADLESS_PORT
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true

[Install]
WantedBy=multi-user.target
UNIT
  if [ -f "$UNIT_PATH" ] && cmp -s "$UNIT_PATH" "$UNIT_PATH.new"; then
    rm -f "$UNIT_PATH.new"
    return 1
  fi
  mv -f "$UNIT_PATH.new" "$UNIT_PATH"
  return 0
}

web_ready() {
  systemctl is-active --quiet "$UNIT_NAME" &&
    "$NODE_BIN" -e '
      fetch(process.argv[1], { signal: AbortSignal.timeout(5000) })
        .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
    ' "http://127.0.0.1:$WEB_PORT/api/health"
}

wait_ready() {
  waited=0
  while [ "$waited" -lt "$READY_SECONDS" ]; do
    if web_ready; then return 0; fi
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

# Both ports must be loopback-only; anything else would expose the raw listener.
assert_loopback() {
  command -v ss >/dev/null 2>&1 || { log "ss not found, skipped the loopback listener check"; return 0; }
  exposed=$(ss -H -ltn | awk -v w=":$WEB_PORT" -v h=":$HEADLESS_PORT" '
    { n = length($4); s = substr($4, n - length(w) + 1) }
    (s == w || substr($4, n - length(h) + 1) == h) && $4 !~ /^127\.0\.0\.1:/ && $4 !~ /^\[::1\]:/ { print $4 }')
  [ -z "$exposed" ] || die "Po is listening beyond loopback: $exposed" 31
}

install_wrapper() {
  wrapper=$APP_ROOT/bin/po-host
  link=$BIN_ROOT/po-host
  for item in "$APP_ROOT" "$STATE_ROOT" "$NODE_DIR"; do
    case $item in *[!A-Za-z0-9_./+-]*) die "unsafe wrapper path" ;; esac
  done
  if [ -e "$link" ] || [ -L "$link" ]; then
    if [ "$(readlink "$link" || true)" != "$wrapper" ]; then link=$BIN_ROOT/po-host-$INSTALL_ID; fi
  fi
  if [ -e "$link" ] || [ -L "$link" ]; then
    [ "$(readlink "$link" || true)" = "$wrapper" ] || refuse "$link is already in use"
  fi
  install -d -o root -g root -m 0755 "$APP_ROOT/bin"
  cat >"$wrapper.new" <<WRAPPER
#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
cd '$STATE_ROOT/workspace'
exec runuser -u '$SVC_USER' -- env -i HOME='$STATE_ROOT/home' PO_HOME='$STATE_ROOT/home/.po' PATH='$RUN_PATH' TERM="\${TERM:-dumb}" '$APP_ROOT/current/node_modules/.bin/po' host "\$@"
WRAPPER
  chown root:root "$wrapper.new"
  chmod 0755 "$wrapper.new"
  mv -f "$wrapper.new" "$wrapper"
  [ -L "$link" ] || ln -s "$wrapper" "$link"
  log "host controls: sudo $link status"
}

remove_wrapper() {
  for link in "$BIN_ROOT/po-host" "$BIN_ROOT/po-host-$INSTALL_ID"; do
    if [ -L "$link" ] && [ "$(readlink "$link")" = "$APP_ROOT/bin/po-host" ]; then rm -f "$link"; fi
  done
}

do_install() {
  : "${PO_VERSION:?PO_SELFHOST_PO_VERSION is required}" "${WEB_VERSION:?PO_SELFHOST_WEB_VERSION is required}"
  host_checks
  ownership_check
  ensure_marker
  RUN_PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
  ensure_user_and_dirs

  REL=$APP_ROOT/releases/po-$PO_VERSION-web-$WEB_VERSION
  install_release
  RUN_PATH=$REL/node_modules/.bin:$RUN_PATH

  # Existing files are preserved by `po init`; `po sync` prepares this release's packages and builds.
  in_workspace "$REL/node_modules/.bin/po" init
  in_workspace "$REL/node_modules/.bin/po" sync

  previous=$(cat "$ACTIVATED" 2>/dev/null || true)
  ln -sfn "$REL" "$APP_ROOT/current.new"
  mv -fT "$APP_ROOT/current.new" "$APP_ROOT/current"

  RUN_PATH=$APP_ROOT/current/node_modules/.bin:$NODE_DIR:/usr/local/bin:/usr/bin:/bin
  changed=0
  if write_unit; then changed=1; systemctl daemon-reload; fi
  systemctl enable "$UNIT_NAME"
  # `activated` is written only after a healthy start, so an interrupted run is retried next time.
  if [ "$previous" != "$REL" ]; then changed=1; fi
  if [ "$changed" = 1 ] || ! systemctl is-active --quiet "$UNIT_NAME"; then
    log "starting $UNIT_NAME"
    systemctl restart "$UNIT_NAME"
  fi

  if ! wait_ready; then
    journalctl -u "$UNIT_NAME" -n 40 --no-pager >&2 || true
    if [ -n "$previous" ] && [ -d "$previous" ] && [ "$previous" != "$REL" ]; then
      log "rolling back to $previous"
      ln -sfn "$previous" "$APP_ROOT/current.new"
      mv -fT "$APP_ROOT/current.new" "$APP_ROOT/current"
      systemctl restart "$UNIT_NAME" || true
    fi
    die "Po did not become ready within ${READY_SECONDS}s; see the journal above" 30
  fi
  assert_loopback
  install_wrapper

  printf '%s\n' "$REL" >"$ACTIVATED"
  for old in "$APP_ROOT"/releases/*; do
    [ -d "$old" ] || continue
    [ "$old" = "$REL" ] || [ "$old" = "$previous" ] || rm -rf "$old"
  done
  log "ready: $REL"
}

do_uninstall() {
  [ "$(id -u)" = 0 ] || die "must run as root: log in as root, or as a user with passwordless sudo"
  ownership_check require
  systemctl disable --now "$UNIT_NAME" 2>/dev/null || true
  rm -f "$UNIT_PATH" "$UNIT_PATH.new"
  systemctl daemon-reload
  remove_wrapper
  rm -rf "$APP_ROOT"
  if [ "$PURGE" = 1 ]; then
    rm -rf "$STATE_ROOT"
    userdel "$SVC_USER" 2>/dev/null || true
    log "removed the service, the application files, all Po data and user $SVC_USER"
  else
    rm -f "$ACTIVATED"
    log "removed the service and application files; kept $STATE_ROOT and user $SVC_USER"
  fi
}

case $MODE in
  ownership) ownership_check; log "ownership ok" ;;
  preflight) host_checks; ownership_check; log "preflight ok (node $("$NODE_BIN" --version) at $NODE_BIN)" ;;
  install) do_install ;;
  uninstall) do_uninstall ;;
  *) die "unknown mode '$MODE'" ;;
esac
