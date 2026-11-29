#!/usr/bin/env bash
set -euo pipefail

# This script only deploys to Solana Devnet. It never changes the CLI's global
# cluster setting and never generates, uploads, or prints a private key.

REPOSITORY="${REKEY_REPOSITORY:-NeonTechno/Solana-Recovers}"
PROGRAM_ID="${REKEY_PROGRAM_ID:-CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS}"
SBF_TAG="${REKEY_SBF_TAG:-}"
PROGRAM_KEYPAIR="${REKEY_PROGRAM_KEYPAIR:-}"
AUTHORITY_KEYPAIR="${REKEY_DEPLOY_AUTHORITY_KEYPAIR:-}"
DEVNET_URL="https://api.devnet.solana.com"

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

command -v solana >/dev/null 2>&1 || fail "Solana CLI is required."
command -v curl >/dev/null 2>&1 || fail "curl is required."
command -v mktemp >/dev/null 2>&1 || fail "mktemp is required."

[[ -n "$SBF_TAG" ]] || fail "Set REKEY_SBF_TAG to a successful main-branch release tag (sbf-<12-char-commit>)."
[[ "$SBF_TAG" =~ ^sbf-[0-9a-f]{12}$ ]] || fail "REKEY_SBF_TAG must look like sbf-0123456789ab."
[[ -n "$PROGRAM_KEYPAIR" && -f "$PROGRAM_KEYPAIR" ]] || fail "Set REKEY_PROGRAM_KEYPAIR to the existing program-ID keypair file."
[[ -n "$AUTHORITY_KEYPAIR" && -f "$AUTHORITY_KEYPAIR" ]] || fail "Set REKEY_DEPLOY_AUTHORITY_KEYPAIR to an owner-controlled, funded Devnet payer keypair."

ACTUAL_PROGRAM_ID="$(solana address -k "$PROGRAM_KEYPAIR")"
[[ "$ACTUAL_PROGRAM_ID" == "$PROGRAM_ID" ]] || fail "Program keypair resolves to $ACTUAL_PROGRAM_ID, but the configured program ID is $PROGRAM_ID. Stop and reconcile the ID before deploying."

AUTHORITY_ADDRESS="$(solana address -k "$AUTHORITY_KEYPAIR")"
BALANCE="$(solana balance "$AUTHORITY_ADDRESS" --url "$DEVNET_URL")"
printf 'Target cluster: Solana Devnet\n'
printf 'Program ID:     %s\n' "$PROGRAM_ID"
printf 'Payer:          %s\n' "$AUTHORITY_ADDRESS"
printf 'Payer balance:  %s\n' "$BALANCE"
printf 'SBF release:    %s\n' "$SBF_TAG"

if [[ "$BALANCE" =~ ^0([.]0+)?[[:space:]]+SOL$ ]]; then
  fail "The deploy payer has no Devnet SOL. Fund it through the official Devnet faucet, then rerun."
fi

if solana program show "$PROGRAM_ID" --url "$DEVNET_URL" >/dev/null 2>&1; then
  fail "A program account already exists at $PROGRAM_ID. This script will not silently upgrade an existing deployment."
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
BASE_URL="https://github.com/$REPOSITORY/releases/download/$SBF_TAG"

curl --fail --location --retry 3 --retry-delay 2 "$BASE_URL/rekey_program.so" -o "$TMP_DIR/rekey_program.so"
curl --fail --location --retry 3 --retry-delay 2 "$BASE_URL/rekey_program.so.sha256" -o "$TMP_DIR/rekey_program.so.sha256"

(
  cd "$TMP_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum --check rekey_program.so.sha256
  elif command -v shasum >/dev/null 2>&1; then
    shasum --algorithm 256 --check rekey_program.so.sha256
  else
    fail "Install sha256sum or shasum to verify the SBF artifact."
  fi
)

PROGRAM_BYTES="$(wc -c < "$TMP_DIR/rekey_program.so" | tr -d ' ')"
printf '\nVerified SBF artifact: %s bytes\n' "$PROGRAM_BYTES"
solana rent "$PROGRAM_BYTES" --url "$DEVNET_URL"

printf '\nThis will submit a real deployment transaction to Solana Devnet.\n'
printf 'It will use the program ID above and the payer/upgrade authority shown above.\n'
read -r -p 'Type DEPLOY DEVNET to continue: ' CONFIRM
[[ "$CONFIRM" == "DEPLOY DEVNET" ]] || fail "Deployment cancelled."

solana program deploy "$TMP_DIR/rekey_program.so" \
  --program-id "$PROGRAM_KEYPAIR" \
  --keypair "$AUTHORITY_KEYPAIR" \
  --url "$DEVNET_URL" \
  --max-sign-attempts 10

printf '\nPost-deployment verification:\n'
solana program show "$PROGRAM_ID" --url "$DEVNET_URL"
printf '\nDeployment command completed. Record the signature, release tag, and artifact SHA-256 for the release record.\n'
