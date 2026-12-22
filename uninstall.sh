#!/bin/sh
# Removes AgentBridge, however it was installed: with install.sh, through npm or
# from a checkout with `bun link`. That includes the original project that this
# one is a fork of, and the Claude Code plugin:
#
#   curl -fsSL https://raw.githubusercontent.com/danielguedesb/agent-bridge/master/uninstall.sh | sh
#
# It closes every room first. Your projects, the data of your rooms and Bun stay.
set -eu

bun=${BUN_INSTALL:-$HOME/.bun}
# `claude plugin marketplace list` leaves a source out once its folder is gone. This file doesn't.
plugins=${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/known_marketplaces.json
removed=
checkout=

fail() {
  printf '%s\n' "$@" >&2
  exit 1
}

# Takes AgentBridge out of a folder that has a bin folder for commands, such as ~/.bun.
clean() {
  for name in @danielguedesb/agentbridge @raysonmeng/agentbridge; do
    for package in "$1/install/global/node_modules/$name" "$1/lib/node_modules/$name"; do
      if ! [ -e "$package" ] && ! [ -L "$package" ]; then continue; fi

      # Bun and npm delete these two by name, also when another program took one.
      for file in "$1/bin/abg" "$1/bin/agentbridge"; do
        case $(readlink "$file") in
          */@danielguedesb/agentbridge/* | */@raysonmeng/agentbridge/*) ;;
          *)
            if [ -e "$file" ] || [ -L "$file" ]; then
              fail "$file isn't part of AgentBridge, but would be deleted with it. Move it to another folder, then run this again."
            fi
            ;;
        esac
      done

      if [ -e "$package/dist/cli.js" ] && command -v bun >/dev/null; then
        bun "$package/dist/cli.js" kill --all || case $? in
          2) fail "Could not close everything, see above. Close what is left, then run this again." ;;
          *) echo "Could not check for open rooms, see above. If an agent still runs, end its process yourself." >&2 ;;
        esac
      fi

      if [ -L "$package" ]; then checkout=$(cd "$package" 2>/dev/null && pwd -P) || checkout=; fi
      if [ "$package" = "$1/lib/node_modules/$name" ]; then
        log=$(npm uninstall -g --prefix "$1" "$name" 2>&1) && [ ! -e "$package" ] ||
          fail "$log" "Could not remove $package. Run this yourself, with sudo in front if you installed it that way:" "  npm uninstall -g --prefix '$1' $name"
      elif [ -L "$package" ]; then
        # Not with `bun unlink`. It needs the checkout, and older versions take any abg along.
        for file in "$1/bin/abg" "$1/bin/agentbridge"; do
          case $(readlink "$file") in */"$name"/*) rm "$file" ;; esac
        done
        rm "$package"
      else
        log=$(BUN_INSTALL=$1 bun remove -g "$name" 2>&1) && [ ! -e "$package" ] ||
          fail "$log" "Could not remove $package. Delete that folder, then run this again."
      fi
      removed=1
    done
  done
}

# All of it is in a function, so that a download that breaks off runs nothing.
main() {
  [ -z "${AGENTBRIDGE_TEAM_SESSION-}${AGENTBRIDGE_CLI-}" ] ||
    fail "This closes every room, also the one you are in. Run it in a terminal outside AgentBridge."
  cd / # Away from any project with its own settings.
  PATH=$PATH:$bun/bin

  # Every folder that the shell looks in, and Bun's.
  rest=$PATH:
  while [ -n "$rest" ]; do
    folder=${rest%%:*}
    folder=${folder%/}
    rest=${rest#*:}
    case $folder in /*/bin) clean "${folder%/bin}" ;; esac
  done
  if [ -n "$removed" ]; then
    echo "Removed AgentBridge. Your projects and the data of your rooms are still there."
    if [ -n "$checkout" ]; then echo "So is the checkout in $checkout. Delete it if you don't need it."; fi
  fi

  if grep -qs '"agentbridge"' "$plugins"; then
    log=$(claude plugin marketplace remove agentbridge 2>&1 </dev/null) ||
      fail "$log" "Could not remove the Claude Code plugin. Run this yourself:" "  claude plugin marketplace remove agentbridge"
    echo "Removed the Claude Code plugin."
    removed=1
  fi

  found=$(command -v abg || command -v agentbridge || :)
  if [ -n "$found" ]; then
    echo "Your shell finds $found, which this script doesn't know. If it is AgentBridge, remove it the way you installed it."
  elif [ -z "$removed" ]; then
    echo "AgentBridge is not installed."
  fi
}

main "$@"
