#!/usr/bin/env bash
# Local user service deployment. No Git push or S3 publication.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
root=$PWD
[[ "$root" -ef "$HOME/webgfa" ]] || { echo 'Run this from the WebGFA service checkout.' >&2; exit 1; }
# Started by the server itself, such as after a GitHub push, this script runs inside
# webgfa.service and the restart below would stop it half way. Continue in a unit of its own.
# Follow it with journalctl --user -u 'webgfa-deploy-*'.
if grep -q '/webgfa\.service\(/\|$\)' /proc/self/cgroup; then
  exec systemd-run --user --collect --unit="webgfa-deploy-$$" --working-directory="$PWD" \
    --setenv=PATH="$PATH" --setenv=HOME="$HOME" bash scripts/deploy.sh
fi
base="$HOME/.local/share/webgfa"
mkdir -p "$base/releases"
waited=
if [[ "${1:-}" == --waited ]]; then
  # Restarted by the lines below, which left the lock open as 9.
  waited=1
  flock -n 9 || { echo 'Run this without --waited.' >&2; exit 1; }
else
  exec 9>"$base/deploy.lock"
  if ! flock -n 9; then
    echo 'Another deployment is running. Waiting for it to finish.' >&2
    flock -w 1800 9 || { echo 'Another deployment is still running.' >&2; exit 1; }
    # A push during the wait may have changed this script. Go on with the current one.
    exec bash scripts/deploy.sh --waited
  fi
fi
# Read the commit only now, so a deploy that waited takes the newest one.
sha=$(git rev-parse HEAD)
if [[ -n "$waited" && $(cat "$base/current/dist/revision" 2>/dev/null) == "$sha" ]]; then
  echo "The other deployment already put $sha live."
  exit 0
fi
[[ -z $(git status --porcelain) ]] || { echo 'Commit or set aside local edits before deploying.' >&2; exit 1; }
release=$(mktemp -d "$base/releases/$sha.XXXXXXXX")
git archive "$sha" | tar -x -C "$release"
cd "$release"
# Reuse the pinned native dependencies from this machine without sharing mutable build output.
cp -a --reflink=auto "$root/node_modules" .
pnpm install --offline --frozen-lockfile --ignore-scripts
/usr/local/bin/node -e "new (require('better-sqlite3'))(':memory:').close()"
# TypeScript resolves the config import at build time. Use the tracked defaults
# until the build is complete, then link the host's private configuration.
cp default-config.json config.json
node_modules/.bin/tsc
rm config.json
mkdir .webgfa-chat
for item in upstream node_modules installed-lock; do
  if [[ -e "$root/.webgfa-chat/$item" ]]; then
    cp -a --reflink=auto "$root/.webgfa-chat/$item" .webgfa-chat/
  fi
done
node chat/build.mjs
# Only the build uses these. The next deploy copies its mirror from the checkout.
rm -rf .webgfa-chat/.next/cache .webgfa-chat/upstream
(cd .webgfa-chat && /usr/local/bin/node -e "new (require('better-sqlite3'))(':memory:').close()")
printf '%s\n' "$sha" > dist/revision
node scripts/release-check.mjs --stamp
/usr/local/bin/node scripts/release-check.mjs
# Keep runtime state outside of releases. Game files come from cdn.ziona.dev through a
# content-addressed cache that every release shares.
mkdir -p "$root/.game-cache"
for item in .env config.json logs .spotify .tiktok .youtube .game-cache; do
  if [[ -e "$root/$item" ]]; then ln -s "$root/$item" "$item"; fi
done
# The unit uses the original SQLite path including its WAL. Keep the tracked
# catalog inside this release and share only the mutable Messages directory.
test -s "$root/data/webgfa.db"
test -d "$root/data/chat"
ln -s "$root/data/chat" data/chat
test -s config.json
test -s .webgfa-chat/.next/BUILD_ID
[[ $(git -C "$root" rev-parse HEAD) == "$sha" ]]
port=$(systemctl --user show webgfa --property=Environment --value | tr ' ' '\n' | sed -n 's/^PORT=//p')
if [[ -z "$port" ]]; then port=$(node -p "require('./config.json').ports.main"); fi
url="http://127.0.0.1:$port"
unit="$HOME/.config/systemd/user/webgfa.service.d/release.conf"
mkdir -p "$(dirname "$unit")"
previous=$(readlink "$base/current" || true)
if [[ -n "$previous" ]]; then
  test -d "$base/current"
  test -f "$unit"
  cp -p "$unit" "$release/previous-release.conf"
elif [[ -e "$unit" || -e "$base/current" ]]; then
  echo 'Inconsistent previous WebGFA release. Check the current link and service drop-in.' >&2
  exit 1
fi
switch_release() {
  ln -s "$1" "$base/current.$$"
  mv -Tf "$base/current.$$" "$base/current"
}
rollback() {
  trap - EXIT
  trap '' HUP INT TERM
  echo 'Release failed health checks. Restoring previous service.' >&2
  rm -f "$base/current.$$" "$unit.$$"
  if [[ -n "$previous" ]]; then
    switch_release "$previous"
    cp -p "$release/previous-release.conf" "$unit.$$"
    mv -Tf "$unit.$$" "$unit"
  else rm -f "$unit" "$base/current"; fi
  systemctl --user daemon-reload
  systemctl --user restart webgfa
  exit 1
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
switch_release "$release"
install -m 600 deploy/systemd/release.conf "$unit.$$"
mv -Tf "$unit.$$" "$unit"
systemctl --user daemon-reload
systemctl --user restart webgfa
curl -fsS --retry 12 --retry-delay 1 --retry-connrefused --max-time 5 "$url/api/version" | grep -F "$sha"
curl -fsS --max-time 10 "$url/api/getTools" | node -e "if (!JSON.parse(require('fs').readFileSync(0)).base) process.exit(1)"
trap - EXIT HUP INT TERM
printf 'Serving %s. Previous release: %s\n' "$release" "${previous:-$root}"
