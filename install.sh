#!/bin/sh
set -eu

fail() {
  printf 'lane: %s\n' "$*" >&2
  exit 1
}

version=
force=
rex=
prompts=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        fail 'usage: sh install.sh [--version vX.Y.Z] [--force] [--rex|--no-rex] [--prompt-hooks]'
      fi
      version=$2
      shift 2
      ;;
    --rex|--no-rex) rex=$1; shift ;;
    --prompt-hooks) prompts=--prompt-hooks; shift ;;
    --force)
      force=--force
      shift
      ;;
    *) fail 'usage: sh install.sh [--version vX.Y.Z] [--force] [--rex|--no-rex] [--prompt-hooks]' ;;
  esac
done

if ! command -v node >/dev/null 2>&1 ||
  ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 3) ? 0 : 1)' 2>/dev/null; then
  fail 'Node.js 20.3.0 or later is required on PATH'
fi

archive=${LANE_INSTALL_ARCHIVE:-}
if [ -z "$version" ] && [ -z "$archive" ]; then
  release=$(curl -q -fsSL https://api.github.com/repos/kong109/lane/releases/latest 2>/dev/null) ||
    fail 'could not find the latest GitHub release'
  version=$(printf '%s\n' "$release" | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).tag_name)' 2>/dev/null) ||
    fail 'could not read the latest GitHub release tag'
  [ -n "$version" ] || fail 'the latest GitHub release has no tag'
fi
if [ -n "$version" ] &&
  ! node -e 'process.exit(/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(process.argv[1]) ? 0 : 1)' "$version"; then
  fail 'expected a release tag such as v0.1.0'
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/lane-install.XXXXXXXX")
trap 'rm -r "$scratch"' 0
trap 'exit 1' HUP INT TERM

if [ -z "$archive" ]; then
  archive=$scratch/release.tar.gz
  curl -q -fsSL "https://github.com/kong109/lane/archive/refs/tags/$version.tar.gz" -o "$archive" 2>/dev/null ||
    fail "could not download lane $version from GitHub"
fi
mkdir "$scratch/source"
tar -xzf "$archive" -C "$scratch/source" --strip-components=1 2>/dev/null ||
  fail 'could not unpack the lane source archive'
[ -f "$scratch/source/scripts/install-release.mjs" ] || fail 'invalid lane source archive'
node "$scratch/source/scripts/install-release.mjs" "$scratch/source" "$version" "$force" "$rex" "$prompts"
