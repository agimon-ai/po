#!/bin/sh
set -eu

# One owner for the Po home, including initialization and sync. This requires a local filesystem with flock support.
exec flock --exclusive --nonblock --no-fork --conflict-exit-code 73 "$HOME/.po-host.lock" sh -eu -c '
  po init
  po sync
  exec po-web --host 127.0.0.1 --port 7533 --headless-port 7534
'
