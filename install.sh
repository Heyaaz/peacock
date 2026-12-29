#!/bin/sh
set -eu

releases="${GAJAE_RELEASES_URL:-https://github.com/Heyaaz/themis/releases}"

fail() {
  printf 'themis: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s)" = "Darwin" ] || fail "Themis runs on macOS only."
[ "$(uname -m)" = "arm64" ] || fail "Themis needs an Apple-silicon Mac."

version="${GAJAE_VERSION:-}"
if [ -z "$version" ]; then
  latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest") ||
    fail "could not reach the release server."
  case "$latest" in
    */releases/tag/*) version="${latest##*/}" ;;
    *) fail "no published release found." ;;
  esac
fi
version="${version#v}"

if [ -n "${GAJAE_INSTALL_DIR:-}" ]; then
  target="$GAJAE_INSTALL_DIR"
elif [ -w /Applications ]; then
  target="/Applications"
else
  target="$HOME/Applications"
fi
mkdir -p "$target"

url="$releases/download/v$version"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

app="Themis"
if ! curl -fsSLI -o /dev/null "$url/Themis-$version-darwin-arm64.zip" &&
  curl -fsSLI -o /dev/null "$url/Peacock-$version-darwin-arm64.zip"; then
  app="Peacock"
fi
name="$app-$version-darwin-arm64.zip"
printf 'Downloading %s %s...\n' "$app" "$version"
curl -fL --progress-bar -o "$work/$name" "$url/$name" || fail "download failed: $url/$name"
curl -fsSL -o "$work/$name.sha256" "$url/$name.sha256" || fail "checksum download failed."
(cd "$work" && shasum -a 256 -c "$name.sha256" >/dev/null) || fail "checksum mismatch; nothing was installed."

ditto -x -k "$work/$name" "$work/app"
[ -d "$work/app/$app.app" ] || fail "the archive does not contain $app.app."

app_running() {
  pgrep -a -f '/(Themis|Peacock|Peacock Native)\.app/Contents/MacOS/(themis|peacock)-native$' >/dev/null 2>&1
}

if app_running; then
  printf 'Quitting the running app...\n'
  for old in Themis Peacock "Peacock Native"; do
    pgrep -a -f "/$old\.app/Contents/MacOS/[a-z]*-native\$" >/dev/null 2>&1 || continue
    osascript -e "quit app \"$old\"" >/dev/null 2>&1 || true
  done
  i=0
  while app_running; do
    i=$((i + 1))
    [ "$i" -le 20 ] || fail "the app is still running. Quit it and run the installer again."
    sleep 0.5
  done
fi

rm -rf "$target/$app.app"
mv "$work/app/$app.app" "$target/$app.app"

printf 'Installed %s %s in %s.\n' "$app" "$version" "$target"
other="Peacock"
note=" Your sessions carry over."
if [ "$app" = "Peacock" ]; then
  other="Themis"
  note=""
  for agent in "$HOME"/Library/LaunchAgents/dev.themis.native.automation.*.plist; do
    [ -f "$agent" ] || continue
    launchctl unload "$agent" >/dev/null 2>&1 || true
    rm -f "$agent" || true
  done
fi
if [ -d "$target/$other.app" ]; then
  if rm -rf "$target/$other.app" 2>/dev/null; then
    printf 'Removed %s.app, the same app under its other name.%s\n' "$other" "$note"
  else
    printf 'themis: %s.app in %s could not be removed. Delete it yourself.\n' "$other" "$target" >&2
  fi
fi
[ ! -d "$target/Peacock Native.app" ] ||
  printf 'The previous Peacock Native.app is still in %s and can be removed.\n' "$target"
[ "${GAJAE_NO_OPEN:-}" = "1" ] || open "$target/$app.app"
