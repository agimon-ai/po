#!/bin/sh
set -eu

image=${1:?Usage: sh smoke.sh IMAGE}
# Keep the named volumes and stopped containers for inspection. Only stop containers created by this run.
run=po-smoke-$(date +%s)-$$
main=
second=
stop() {
  if [ -n "$second" ]; then docker stop "$second" || true; fi
  if [ -n "$main" ]; then docker stop "$main" || true; fi
}
trap stop EXIT
home=$run-home
workspace=$run-workspace
docker volume create "$home"
docker volume create "$workspace"
main=$(docker run -d --name "$run" --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=volume,source=$home,target=/var/lib/po/home" \
  --mount "type=volume,source=$workspace,target=/workspace" "$image")
ready() {
  n=0
  while [ "$n" -lt 100 ]; do
    status=$(docker inspect --format '{{.State.Status}}/{{.State.Health.Status}}' "$main")
    case $status in
      running/healthy) return 0 ;;
      running/*) sleep 3 ;;
      *) break ;;
    esac
    n=$((n + 1))
  done
  echo >&2 "Po health did not pass: $status ($run)"
  return 1
}
ready
[ -z "$(docker port "$main")" ]
docker exec "$main" sh -eu -c '
  [ "$(id -u)" = 1000 ]
  [ -z "$(find /opt/po \( -type f -o -type d \) \( ! -uid 0 -o -perm /022 \) -print -quit)" ]
  [ -z "$(find /opt/po -name .po-snapshots -print -quit)" ]
  printf verified > "$HOME/.smoke-home"
  printf verified > /workspace/.smoke-workspace
'
# 7533 and 7534 are 1D6D and 1D6E in /proc/net/tcp, with 0100007F for 127.0.0.1.
docker exec "$main" awk '$4 == "0A" && $2 ~ /:1D6[DE]$/ { if ($2 !~ /^0100007F:/) bad=1; seen[$2]=1 } END { exit !(length(seen)==2 && !bad) }' /proc/net/tcp /proc/net/tcp6
second=$(docker run -d --name "$run-second" \
  --mount "type=volume,source=$home,target=/var/lib/po/home" "$image")
[ "$(docker wait "$second")" = 73 ]
second=
printf '%s\n' 'Shared Po home rejected a second owner with exit 73.'
docker restart "$main"
ready
docker exec "$main" sh -eu -c '
  [ "$(cat "$HOME/.smoke-home")" = verified ]
  [ "$(cat /workspace/.smoke-workspace)" = verified ]
  [ -z "$(find /opt/po -name .po-snapshots -print -quit)" ]
'
printf '%s\n' 'Non-root startup, loopback listeners, and restart with both volumes passed.'
