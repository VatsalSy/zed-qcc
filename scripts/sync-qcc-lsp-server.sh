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

# Stage a complete candidate first; a failed rebase leaves the live snapshot alone.
STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zed-qcc.XXXXXXXX")"
trap 'rm -rf "${STAGING_DIR}"' EXIT
mkdir "${STAGING_DIR}/lsp"
for file in basiliskDetect basiliskDocs basiliskLanguage clangdClient clangdConfig diagnostics pathUtils projectConfig server symbols; do
  cp "${SOURCE_OUT}/${file}.js" "${STAGING_DIR}/lsp/"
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
