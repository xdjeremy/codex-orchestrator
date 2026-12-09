#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    echo 'Usage: scripts/install-worker-kit.sh <target-git-repository>' >&2
    exit 2
fi

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
source_kit="$script_dir/../worker-kit"
repository=https://github.com/michael-denyer/pstack-claude.git
version=v0.9.180
commit=dd13d7a8dd3fce3f477e57ecdd2e75775c8adbd4
target=$(git -C "$1" rev-parse --show-toplevel)
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
trap 'exit 1' HUP INT TERM

git init --bare --quiet "$temp/upstream"
git -C "$temp/upstream" fetch --quiet --depth=1 --no-tags "$repository" "refs/tags/$version"
actual=$(git -C "$temp/upstream" rev-parse 'FETCH_HEAD^{commit}')
if [ "$actual" != "$commit" ]; then
    echo 'The upstream release tag does not match the pinned pstack commit.' >&2
    exit 1
fi
git -C "$temp/upstream" archive --output="$temp/pstack.tar" "$commit" plugins/pstack/skills plugins/pstack/LICENSE
tar -xf "$temp/pstack.tar" -C "$temp"
upstream="$temp/plugins/pstack"
printf '%s\n' "$commit" > "$temp/pstack.lock"
printf 'Upstream %s\nRelease %s\nCommit %s\nInstalled path .agents/skills\nLicense pstack.LICENSE\n' \
    "$repository" "$version" "$commit" > "$temp/pstack.PROVENANCE"

# Preflight every destination before writing, including symlinked parent paths.
for directory in .agents .agents/skills .rakazo; do
    path="$target/$directory"
    if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
        echo "Cannot install into $directory" >&2
        exit 1
    fi
done

check_destination() {
    existing=$2
    if [ ! -e "$existing" ] && [ ! -L "$existing" ]; then return; fi
    if [ ! -L "$existing" ]; then
        if [ -d "$1" ] && [ -d "$existing" ] && diff -qr "$1" "$existing" >/dev/null 2>&1; then return; fi
        if [ -f "$1" ] && [ -f "$existing" ] && cmp -s "$1" "$existing"; then return; fi
        # Permit only the known unmodified v0.1.0/v0.2.0 release file to be upgraded.
        if [ -n "${3:-}" ] && [ -f "$existing" ] &&
            [ "$(git -C "$temp/upstream" hash-object --no-filters "$existing")" = "$3" ]; then return; fi
    fi
    echo "Existing file or skill differs from pinned kit: $existing" >&2
    exit 1
}

# Full skill folders preserve the sibling links used by pstack workflows.
for skill in "$upstream/skills/"*; do
    check_destination "$skill" "$target/.agents/skills/$(basename "$skill")"
done
check_destination "$source_kit/worker.py" "$target/.rakazo/worker.py" bde8c89046a15cc563441885563f884826d8126e
check_destination "$source_kit/WORKFLOW.md" "$target/.rakazo/WORKFLOW.md" 1b090ffb5ce2fcee5e333c86baa1e06120f68ea1
check_destination "$upstream/LICENSE" "$target/.rakazo/pstack.LICENSE"
check_destination "$temp/pstack.lock" "$target/.rakazo/pstack.lock"
check_destination "$temp/pstack.PROVENANCE" "$target/.rakazo/pstack.PROVENANCE"

mkdir -p "$target/.agents/skills" "$target/.rakazo"
copy_missing() {
    if [ ! -e "$2" ]; then cp -R "$1" "$2"; fi
}
for skill in "$upstream/skills/"*; do
    copy_missing "$skill" "$target/.agents/skills/$(basename "$skill")"
done
for name in worker.py WORKFLOW.md; do
    if ! cmp -s "$source_kit/$name" "$target/.rakazo/$name"; then
        cp "$source_kit/$name" "$target/.rakazo/$name"
    fi
done
copy_missing "$upstream/LICENSE" "$target/.rakazo/pstack.LICENSE"
copy_missing "$temp/pstack.lock" "$target/.rakazo/pstack.lock"
copy_missing "$temp/pstack.PROVENANCE" "$target/.rakazo/pstack.PROVENANCE"

echo 'Installed the Rakazo worker and pinned pstack skills. Review and commit them in the target repository.'
