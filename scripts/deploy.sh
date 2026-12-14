#!/usr/bin/env bash
# Local user service deployment. No Git push or S3 publication.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
root=$PWD
[[ "$root" -ef "$HOME/webgfa" ]] || { echo 'Run this from the WebGFA service checkout.' >&2; exit 1; }
base="$HOME/.local/share/webgfa"
mkdir -p "$base/releases"
exec 9>"$base/deploy.lock"
flock -n 9 || { echo 'Another deployment is running.' >&2; exit 1; }
sha=$(git rev-parse HEAD)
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
(cd .webgfa-chat && /usr/local/bin/node -e "new (require('better-sqlite3'))(':memory:').close()")
printf '%s\n' "$sha" > dist/revision
node scripts/release-check.mjs --stamp
/usr/local/bin/node scripts/release-check.mjs
# Keep runtime state outside of releases. Only the untracked game libraries are shared.
for item in .env config.json logs .spotify .tiktok .youtube static/games/{bundle-files,downloaded,recovered-gn,recovered-lfg,standalone,vendor-gn,vendor-weblfg}; do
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
