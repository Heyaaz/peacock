#!/bin/sh
set -eu

releases="${GAJAE_RELEASES_URL:-https://github.com/Heyaaz/peacock/releases}"

fail() {
  printf 'peacock: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s)" = "Darwin" ] || fail "Peacock runs on macOS only."
[ "$(uname -m)" = "arm64" ] || fail "Peacock needs an Apple-silicon Mac."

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

app="Peacock Native"
process="peacock-native"
name="Peacock-Native-$version-darwin-arm64.zip"
printf 'Downloading %s %s...\n' "$app" "$version"
curl -fL --progress-bar -o "$work/$name" "$url/$name" || fail "download failed: $url/$name"
curl -fsSL -o "$work/$name.sha256" "$url/$name.sha256" || fail "checksum download failed."
(cd "$work" && shasum -a 256 -c "$name.sha256" >/dev/null) || fail "checksum mismatch; nothing was installed."

ditto -x -k "$work/$name" "$work/app"
[ -d "$work/app/$app.app" ] || fail "the archive does not contain $app.app."

if pgrep -x "$process" >/dev/null 2>&1; then
  printf 'Quitting the running %s...\n' "$app"
  osascript -e "quit app \"$app\"" >/dev/null 2>&1 || true
  i=0
  while pgrep -x "$process" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -le 20 ] || fail "$app is still running. Quit it and run the installer again."
    sleep 0.5
  done
fi

rm -rf "$target/$app.app"
mv "$work/app/$app.app" "$target/$app.app"

printf 'Installed %s %s in %s.\n' "$app" "$version" "$target"
[ ! -d "$target/Peacock.app" ] ||
  printf 'The old Electron Peacock.app is still in %s. Quit it before opening %s; the first launch copies its data, and you can remove it when you no longer need it.\n' "$target" "$app"
[ "${GAJAE_NO_OPEN:-}" = "1" ] || open "$target/$app.app"
