#!/bin/sh
# Installs AgentBridge, or updates it to the latest release:
#
#   curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/install.sh | sh
#
# It adds one global Bun package, and Bun itself if that is missing.
# To install another release, name it: ... | sh -s 0.2.0
# `abg update` runs this file too.
set -eu

releases=${AGENTBRIDGE_RELEASES:-https://github.com/danielguedesb/agent-bridge/releases}
uninstall=https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/uninstall.sh
package=@danielguedesb/agentbridge
needs=1.3.11

fail() {
  printf '%s\n' "$@" >&2
  exit 1
}

# All of it is in a function, so that a download that breaks off runs nothing.
main() {
  case $(uname -s) in
    Darwin | Linux) ;;
    *) fail "AgentBridge runs on macOS and Linux." ;;
  esac

  cd / # Away from any project with its own Bun settings.
  user_path=$PATH
  bin=${BUN_INSTALL:-$HOME/.bun}/bin
  PATH=$PATH:$bin
  before=$(command -v abg || :)
  in_profile=
  if ! command -v bun >/dev/null; then
    echo "Installing Bun, which runs AgentBridge..."
    # It adds itself to a shell profile that exists. A new Mac has none.
    case ${SHELL-} in */zsh) touch "$HOME/.zshrc" 2>/dev/null || : ;; esac
    log=$(curl -fsSL https://bun.sh/install | PATH=$user_path bash) || :
    command -v bun >/dev/null || fail "Could not install Bun. See https://bun.sh/docs/installation"
    if echo "$log" | grep '^Added '; then in_profile=1; fi
  fi
  bun -e "process.exit(Bun.semver.satisfies(Bun.version, '>=$needs') ? 0 : 1)" 2>/dev/null ||
    fail "AgentBridge needs Bun $needs or newer. You have $(bun --version). Update it with: bun upgrade"

  version=${1-}
  if [ -z "$version" ]; then
    latest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$releases/latest") ||
      fail "Could not reach $releases. Check your connection and try again."
    version=${latest##*/tag/v}
  fi
  echo "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+' || fail "Found no release to install at $releases"

  # Bun before 1.4.4 would replace another program without a word.
  for file in "$bin/abg" "$bin/agentbridge"; do
    if [ -f "$file" ] && [ ! -L "$file" ] && ! grep -q agentbridge "$file"; then
      fail "$file is another program. Move it to another folder, then install again."
    fi
  done

  echo "Installing AgentBridge $version..."
  # With the name and an address of its own for each version, Bun replaces the
  # package only after a complete download.
  log=$(bun add -g "$package@$releases/download/v$version/agentbridge.tgz" 2>&1) || {
    case $log in
      # Bun 1.4.4 and newer don't replace a command that something else put in their folder.
      *EEXIST*)
        fail "$log" "There is another abg or agentbridge in $(bun pm bin -g 2>/dev/null)." \
          "If it is an older AgentBridge, this removes it and closes all rooms:" "  curl -fsSL $uninstall | sh" \
          "If it is another program, move it to another folder. Then install again."
        ;;
    esac
    fail "$log" "Could not install AgentBridge $version. Check your connection and try again."
  }
  bin=$(bun pm bin -g 2>/dev/null)
  runs=$("$bin/abg" --version 2>&1) || :
  [ "$runs" = "agentbridge v$version" ] || fail "AgentBridge $version was installed, but $bin/abg --version says:" "$runs"

  found=$(PATH=$user_path && command -v abg || :)
  if [ "$found" -ef "${AGENTBRIDGE_CLI-}" ]; then found=$bin/abg; fi # The room's own, inside a room.
  if [ -z "$found" ] && [ -n "$in_profile" ]; then
    echo "Done. Open a new terminal, go to a project and run: abg start"
  elif [ -z "$found" ]; then
    echo "Done. Your shell doesn't find it yet. Add this line to your shell profile, such as ~/.zshrc, and open a new terminal:"
    echo "  export PATH=\"$bin:\$PATH\""
  elif ! [ "$found" -ef "$bin/abg" ]; then
    echo "Done, but your shell still finds another abg first: $found"
    echo "Put $bin first in your PATH. Or close all rooms and remove every AgentBridge with this command, then install again:"
    echo "  curl -fsSL $uninstall | sh"
  elif [ -n "$before" ]; then
    echo "Done. Agents that are running keep the old version until you restart them."
  else
    echo "Done. Go to a project and run: abg start"
  fi
}

main "$@"
