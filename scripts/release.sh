#!/bin/bash
# Publish one tested bundle from the current master. Compatible with macOS Bash.
set -euo pipefail

fail() { echo "release: $*" >&2; exit 1; }
usage() { fail "Usage: scripts/release.sh patch|minor|major [--notes FILE] [--dry-run] [--yes]"; }

level=${1:-}
case "$level" in patch|minor|major) shift ;; *) usage ;; esac
dry=false
yes=false
notes=
while (( $# )); do
  case "$1" in
    --dry-run) dry=true ;;
    --yes) yes=true ;;
    --notes)
      [[ $# -ge 2 && -f "$2" && -r "$2" ]] || fail "Pass a readable file to --notes."
      notes=$2
      shift ;;
    *) usage ;;
  esac
  shift
done
[[ -z "$notes" || "$notes" == /* ]] || notes="$PWD/$notes"
cd "$(dirname "$0")/.."
root=$PWD

check_master() {
  [[ $(git branch --show-current) == master ]] || fail "Run on master."
  local changes
  changes=$(git status --porcelain --untracked-files=normal)
  [[ -z "$changes" ]] || fail "Start with a clean checkout. See git status."
}

check_master
base=$(git rev-parse HEAD)
pin=$(bun -p 'require("./package.json").packageManager')
[[ "bun@$(bun --version)" == "$pin" ]] || fail "Use $pin to build the release."
repo=$(bun -p 'new URL(require("./package.json").repository.url).pathname.slice(1).replace(/\.git$/, "")')
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "Check repository.url in package.json."
remote=$(git remote get-url --push origin)
case "${remote%.git}" in
  */github.com/"$repo"|git@github.com:"$repo"|ssh://git@github.com/"$repo") ;;
  *github.com[/:]*) fail "The push URL for origin must point to $repo." ;;
esac
git fetch --tags origin refs/heads/master:refs/remotes/origin/master
[[ "$base" == "$(git rev-parse origin/master)" ]] || fail "Reconcile master with origin/master first."
if ! $dry; then
  gh auth status --hostname github.com >/dev/null 2>&1 || fail "Sign in with gh auth login first."
fi

# A separate build keeps even ignored dist files and concurrent edits intact.
out=$(mktemp -d "${TMPDIR:-/tmp}/agentbridge-release.XXXXXXXX")
asset="$out/agentbridge.tgz"
files=(package.json .claude-plugin/marketplace.json plugins/agentbridge/.claude-plugin/plugin.json
       plugins/agentbridge/server/bridge-server.js plugins/agentbridge/server/daemon.js)
next="No release commit was made. Fix the error and rerun the script."
finish() {
  local status=$?
  cd "$root"
  rm -rf -- "$out/build"
  if (( status )); then echo "$next" >&2; fi
}
trap finish EXIT
git clone --quiet --local "$root" "$out/build"
cd "$out/build"
[[ $(git rev-parse HEAD) == "$base" ]] || fail "HEAD changed while preparing the build."
# Not a link to the checkout's own. The bundles would name that folder.
bun install --frozen-lockfile --ignore-scripts
tag=v$(bun scripts/bump-version.mjs "$level")
if git show-ref --verify --quiet "refs/tags/$tag"; then fail "$tag already exists. Inspect the previous release."; fi
stamp=$(bun scripts/bundle-commit.cjs)
AGENTBRIDGE_BUILD_COMMIT_OVERRIDE="$stamp" bun run build:plugin
bun run build:cli
bun run check
bun run smoke:built --skip-build
bun scripts/pack-release.mjs "$asset"
bun scripts/smoke-release.mjs "$asset"
git diff --binary -- "${files[@]}" > "$out/release.patch"
cd "$root"

if [[ -n "$notes" ]]; then
  cat "$notes" > "$out/notes.md"
else
  last=$(git describe --tags --abbrev=0 "$base" 2>/dev/null || true)
  git log --no-merges --format='- %s' "${last:+$last..}$base" |
    awk '/^- (feat|fix)(\([^)]*\))?!?:/' > "$out/notes.md"
fi
cat >> "$out/notes.md" <<EOF


### Install

    curl -fsSL https://raw.githubusercontent.com/$repo/master/install.sh | sh

### Update

    abg update
EOF
echo "Tested $repo $tag. Package: $asset"
echo "Release notes: $out/notes.md"
if $dry; then echo "Dry run complete. No commit, tag or release created."; exit 0; fi
if ! $yes; then
  printf 'Push master and %s and publish to %s? [y/N] ' "$tag" "$repo"
  read -r answer || answer=
  [[ "$answer" == y || "$answer" == Y ]] || { echo "Cancelled."; exit 0; }
fi

check_master
[[ $(git rev-parse HEAD) == "$base" ]] || fail "HEAD changed during the build."
create=(gh release create "$tag" "$asset" --repo "$repo" --verify-tag --latest --title "$tag" --notes-file "$out/notes.md")
printf -v retry '%q ' "${create[@]}"
push="git push --atomic origin master $tag"
next="Check git status. No push attempted. Resolve the error and retry the release."
git apply --index "$out/release.patch"
next="Release changes staged. Inspect git status and finish the commit, then tag $tag, run $push and $retry"
git commit -m "chore(release): $tag" -- "${files[@]}"
next="Release committed locally. Inspect $tag before retrying git tag -m $tag $tag, then run $push and $retry"
git tag -m "$tag" "$tag" # Git refuses a signed tag without a message.
next="Check origin for master and $tag. If unchanged, retry $push then $retry"
git push --atomic origin master "$tag"
next="Master and $tag pushed. Check gh release view $tag --repo $repo for a partial release. If absent, run $retry"
"${create[@]}"

next="$tag is live. Check the latest download and retry install.sh in an empty HOME. Expect agentbridge $tag. Do not rerun the version bump."
mkdir "$out/home"
clean=(env -i HOME="$out/home" PATH="$PATH")
"${clean[@]}" sh install.sh >/dev/null # Its advice is for people who install.
actual=$("${clean[@]}" "$out/home/.bun/bin/abg" --version)
[[ "$actual" == "agentbridge $tag" ]] || fail "Fresh install reported '$actual'."
echo "Verified $actual from the latest GitHub release."
