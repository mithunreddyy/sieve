#!/bin/sh
# Install Sieve's binaries (sieve, sieve-hook) into ${SIEVE_HOME:-~/.sieve}/bin.
#
#   curl -fsSL https://raw.githubusercontent.com/mithunreddyy/sieve/main/install.sh | sh
#   sh install.sh --version 0.1.0
#
# What it does: downloads one release archive and the release's SHA256SUMS, checks the archive against
# them, checks that the new binary runs, then replaces the two files. Nothing is installed if any check fails.
# What it does not do: edit your shell profile, change your PATH, or configure any agent. It prints the next
# steps; `sieve setup --dry-run` shows exactly what setup would change before you run it for real.
#
# Environment: SIEVE_HOME (install root), SIEVE_VERSION (same as --version),
# SIEVE_RELEASE_BASE (a mirror, or file:// for testing; default is the GitHub release for the version).
#
# The whole script is one function called on the last line, so a download that is cut off halfway
# never runs a partial command.

DEFAULT_VERSION="0.1.0"

sieve_install() {
  set -eu
  version="${SIEVE_VERSION:-$DEFAULT_VERSION}"
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) version="${2:?--version needs a value}"; shift 2 ;;
      -h|--help) sed -n '2,15p' "$0" 2>/dev/null || true; return 0 ;;
      *) echo "install.sh: unknown option $1" >&2; return 2 ;;
    esac
  done
  case "$version" in
    [0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "install.sh: the version must look like 0.1.0, got '$version'" >&2; return 2 ;;
  esac

  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) plat=darwin-arm64 ;;
    Darwin-x86_64) plat=darwin-x64 ;;
    Linux-x86_64) plat=linux-x64 ;;
    Linux-aarch64|Linux-arm64) plat=linux-arm64 ;;
    *) echo "install.sh: there is no release for $(uname -s) $(uname -m) (macOS and Linux on x64 or arm64 only)" >&2; return 1 ;;
  esac

  dest="${SIEVE_HOME:-$HOME/.sieve}/bin"
  base="${SIEVE_RELEASE_BASE:-https://github.com/mithunreddyy/sieve/releases/download/v$version}"
  archive="sieve-$version-$plat.tar.gz"
  mkdir -p "$dest"
  stage=$(mktemp -d "$dest/.install.XXXXXX")
  trap 'rm -rf "$stage"' EXIT

  echo "Downloading $base/$archive and SHA256SUMS"
  curl -fsSL "$base/$archive" -o "$stage/$archive" || { echo "install.sh: could not download $archive. Nothing installed." >&2; return 1; }
  curl -fsSL "$base/SHA256SUMS" -o "$stage/SHA256SUMS" || { echo "install.sh: could not download SHA256SUMS. Nothing installed." >&2; return 1; }

  want=$(awk -v f="$archive" '$2 == f || $2 == "*" f { print $1 }' "$stage/SHA256SUMS")
  [ -n "$want" ] || { echo "install.sh: SHA256SUMS has no line for $archive. Nothing installed." >&2; return 1; }
  if command -v shasum >/dev/null 2>&1; then got=$(shasum -a 256 "$stage/$archive" | awk '{print $1}')
  elif command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$stage/$archive" | awk '{print $1}')
  else echo "install.sh: neither shasum nor sha256sum is available, so the download cannot be checked. Nothing installed." >&2; return 1; fi
  [ "$want" = "$got" ] || { echo "install.sh: checksum mismatch for $archive (expected $want, got $got). Nothing installed." >&2; return 1; }

  tar -xzf "$stage/$archive" -C "$stage" || { echo "install.sh: the archive cannot be unpacked. Nothing installed." >&2; return 1; }
  for f in sieve sieve-hook; do
    [ -f "$stage/sieve-$version-$plat/$f" ] || { echo "install.sh: $f is not in the archive. Nothing installed." >&2; return 1; }
    mv "$stage/sieve-$version-$plat/$f" "$stage/$f"
    chmod +x "$stage/$f"
  done
  "$stage/sieve" version >/dev/null 2>&1 || { echo "install.sh: the new sieve binary does not run on this machine. Nothing installed." >&2; return 1; }

  for f in sieve-hook sieve; do mv -f "$stage/$f" "$dest/$f"; done
  echo "Installed $("$dest/sieve" version) to $dest"
  # A running daemon finishes its work and exits; the next hook starts the new binary.
  "$dest/sieve" daemon stop >/dev/null 2>&1 || true

  case ":$PATH:" in
    *":$dest:"*) ;;
    *) echo "Note: $dest is not on your PATH. Add it yourself, or run $dest/sieve directly. This script does not edit your shell profile." ;;
  esac
  echo "Next: $dest/sieve setup --dry-run     shows what it would change in your agents' config; nothing is changed until you drop --dry-run."
}

sieve_install "$@"
