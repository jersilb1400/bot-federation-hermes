#!/usr/bin/env sh
# Install the Bot Federation CLI (@bot-federation/cli), but only when the
# operator explicitly opts in. This script is never called by the plugin at
# runtime, and it never escalates privileges or uses curl|sh.
#
#   ./scripts/install-sidecar.sh          # print the pinned command, change nothing
#   ./scripts/install-sidecar.sh --yes    # run the pinned npm install
#
# The package is pinned to exactly 0.1.0. npm lifecycle scripts are disabled
# with --ignore-scripts; --ignore-scripts reduces, but does not remove,
# supply-chain risk from installing a third-party package. Review the package
# and its registry metadata before opting in.
#
# Exit codes:
#   0  bfed already present, or the install succeeded
#   1  npm missing / install failed / bfed not found afterwards
#   2  bad usage
#   3  consent not given (no --yes)
set -eu

PACKAGE="@bot-federation/cli"
VERSION="0.1.0"
SPEC="${PACKAGE}@${VERSION}"
ASSUME_YES=0

usage() {
    cat <<'EOF'
Usage: scripts/install-sidecar.sh [--yes]

Installs @bot-federation/cli@0.1.0 globally with npm and lifecycle scripts
disabled. Without --yes it prints the exact command and exits 3 without
changing anything. The plugin works without bfed; real transport needs it.

Options:
  --yes, -y   opt in to the pinned global npm install
  --help, -h  show this help

Exit codes: 0 already installed/success, 1 failure, 2 bad usage,
3 consent not given.
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --yes|-y)
            ASSUME_YES=1
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            printf 'Unknown option: %s\n' "$1" >&2
            usage >&2
            exit 2
            ;;
    esac
    shift
done

if command -v bfed >/dev/null 2>&1; then
    printf 'bfed is already installed: %s\n' "$(command -v bfed)"
    installed_version="$(bfed --version 2>/dev/null || true)"
    printf 'Version: %s\n' "${installed_version:-unknown}"
    case "$installed_version" in
        *"$VERSION"*) ;;
        *) printf 'Note: this is not the pinned %s build; the script does not replace it.\n' "$VERSION" ;;
    esac
    printf 'No changes made. Remove the existing bfed first if you need to\n'
    printf 'replace it with the pinned %s build.\n' "$VERSION"
    exit 0
fi

if ! command -v npm >/dev/null 2>&1; then
    printf 'npm was not found. Install Node.js 20.11 or newer, then re-run.\n' >&2
    printf 'The plugin works without bfed; real transport needs the CLI.\n' >&2
    exit 1
fi

printf 'This will run:\n'
printf '  npm install --global --ignore-scripts --no-audit --no-fund %s\n' "$SPEC"
printf '\nPinned version: %s (no latest tag, no version range).\n' "$VERSION"
printf 'npm lifecycle scripts are disabled with --ignore-scripts.\n'

if [ "$ASSUME_YES" -ne 1 ]; then
    printf 'No changes made. Re-run with --yes to opt in.\n'
    exit 3
fi

if ! npm install --global --ignore-scripts --no-audit --no-fund "$SPEC"; then
    printf 'npm install failed. If this is a permissions error, configure an npm\n' >&2
    printf 'user prefix (npm config set prefix ~/.npm-global) instead of\n' >&2
    printf 'escalating privileges.\n' >&2
    exit 1
fi

if ! command -v bfed >/dev/null 2>&1; then
    printf 'The package installed, but bfed is not on PATH.\n' >&2
    printf "Add npm's global bin directory to PATH, or set BFED_BIN to the bfed\n" >&2
    printf 'executable path in the environment that runs Hermes.\n' >&2
    exit 1
fi

printf '\nInstalled bfed: %s\n' "$(command -v bfed)"
installed_version="$(bfed --version 2>/dev/null || true)"
printf 'Reported version: %s\n' "${installed_version:-unknown (bfed --version failed)}"
case "$installed_version" in
    *"$VERSION"*) ;;
    *) printf 'Warning: bfed did not report %s. Check PATH and the installed package.\n' "$VERSION" ;;
esac
printf '\nInstalled package:\n'
npm ls --global --depth=0 "$PACKAGE" 2>/dev/null || true
printf '\nVerify registry signatures (npm 9+):\n  npm audit signatures\n'
printf 'Compare the installed version with the registry metadata:\n'
printf '  npm view %s dist.integrity dist.tarball\n' "$SPEC"
