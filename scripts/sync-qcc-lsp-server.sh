#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_SOURCE_REPO="${REPO_ROOT}/../qcc-lsp"
if [[ -d "${DEFAULT_SOURCE_REPO}/server/out" ]]; then
  SOURCE_REPO="${1:-${DEFAULT_SOURCE_REPO}}"
elif [[ $# -ge 1 ]]; then
  SOURCE_REPO="$1"
else
  cat >&2 <<EOF
Error: qcc-lsp source repository not found at default location:
  ${DEFAULT_SOURCE_REPO}

Run this script with a qcc-lsp checkout path containing 'server/out', for example:
  ${0} /path/to/qcc-lsp
EOF
  exit 1
fi
SOURCE_OUT="${SOURCE_REPO}/server/out"
DEST_DIR="${REPO_ROOT}/lsp"

if [[ ! -d "${SOURCE_OUT}" ]]; then
  echo "qcc-lsp server out directory not found: ${SOURCE_OUT}" >&2
  exit 1
fi

# Only the standalone CLI can be omitted. A new helper, even in a subdirectory,
# needs a packaging decision before any part of the snapshot is replaced.
MODULES=(basiliskDetect.js basiliskDocs.js basiliskLanguage.js clangdClient.js
  clangdConfig.js diagnostics.js pathUtils.js projectConfig.js server.js symbols.js)
check_modules() {
  local root="$1" kind="$2" file module
  shift 2
  if [[ -L "$root" || ! -d "$root" ]]; then
    printf 'Expected a regular %s directory: %q\n' "$kind" "$root" >&2
    return 1
  fi
  # Copying in place would also overwrite a backup linked to the same inode.
  if [[ "$kind" == destination ]]; then
    local shared
    shared=$(find "$root" -type f -links +1 -print)
    if [[ -n "$shared" ]]; then
      printf 'Unexpected destination module with multiple links: %q\n' "$shared" >&2
      return 1
    fi
  fi
  find "$root" ! -type d -print0 |
    while IFS= read -r -d '' file; do
      if [[ ! -L "$file" && -f "$file" ]]; then
        # Only the upstream compiler output includes build metadata.
        case "$kind:$file" in
          upstream:*.d.ts|upstream:*.d.ts.map|upstream:*.js.map|upstream:*.tsbuildinfo) continue ;;
        esac
        for module in "$@"; do
          if [[ "$file" == "$root/$module" ]]; then
            continue 2
          fi
        done
      fi
      printf 'Unexpected %s module: %q\n' "$kind" "$file" >&2
      exit 1
    done
}
check_modules "$SOURCE_OUT" upstream "${MODULES[@]}" cli.js
# Reject obsolete files and links instead of overwriting or deleting them.
check_modules "$DEST_DIR" destination "${MODULES[@]}" local-policy.js UPSTREAM.txt

# Stage a complete candidate first; a failed rebase leaves the live snapshot alone.
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zed-qcc.XXXXXXXX")"
trap 'rm -rf "${STAGING_DIR}"' EXIT
mkdir "${STAGING_DIR}/lsp"
for file in "${MODULES[@]}"; do
  cp "${SOURCE_OUT}/${file}" "${STAGING_DIR}/lsp/"
done
# Ignore inherited Git state and any repository around the staging area.
# Otherwise git apply can silently skip every path outside the current prefix.
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
if ! (
  cd "${STAGING_DIR}" || exit 1
  GIT_CEILING_DIRECTORIES="$(cd .. && pwd -P)" git apply "${SCRIPT_DIR}/zed-server-hardening.patch"
); then
  echo "Zed's local runtime hardening patch no longer applies; rebase and review it before syncing." >&2
  exit 1
fi
for file in "${STAGING_DIR}/lsp/"*.js; do
  node --check "${file}"
done
# The patched server also requires Zed's own policy. Check it at publication.
POLICY="${DEST_DIR}/local-policy.js"
if [[ -L "${POLICY}" || ! -f "${POLICY}" || ! -s "${POLICY}" ]]; then
  echo "Missing or invalid local-policy.js in the Zed snapshot." >&2
  exit 1
fi
node --check "${POLICY}"
cp "${STAGING_DIR}/lsp/"*.js "${DEST_DIR}/"

SOURCE_COMMIT="unknown"
if git -C "${SOURCE_REPO}" rev-parse --verify HEAD >/dev/null 2>&1; then
  SOURCE_COMMIT="$(git -C "${SOURCE_REPO}" rev-parse HEAD)"
fi

SOURCE_REPO_ID="unknown"
if git -C "${SOURCE_REPO}" config --get remote.origin.url >/dev/null 2>&1; then
  SOURCE_REPO_ID="$(git -C "${SOURCE_REPO}" config --get remote.origin.url)"
elif [[ -n "${SOURCE_REPO}" ]]; then
  SOURCE_REPO_ID="$(basename "${SOURCE_REPO}")"
fi

cat > "${DEST_DIR}/UPSTREAM.txt" <<EOF
source_repo = ${SOURCE_REPO_ID}
source_commit = ${SOURCE_COMMIT}
source_subdir = server/out
sync_script = scripts/sync-qcc-lsp-server.sh
EOF

echo "Synced qcc-lsp server snapshot to ${DEST_DIR}" >&2
