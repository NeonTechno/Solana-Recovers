# ReKey Devnet deployment runbook

This runbook deploys the commit-pinned SBF artifact produced by the **Build Solana Program** workflow. It is deliberately manual: CI builds and publishes the artifact but never submits a chain transaction.

## Release gates

Do not deploy until all of the following are true:

- Main-branch CI and the SBF build workflow are green for the exact commit being released.
- The program has been reviewed and the required local-validator/account-constraint tests are complete.
- The owner has the program-ID keypair matching `CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS`, or has explicitly approved a new program ID and synchronized it across `declare_id!`, `Anchor.toml`, the API configuration and the release record.
- A separate owner-controlled Devnet payer/upgrade-authority keypair has enough SOL for the program's rent-exempt allocation and transaction fees.
- The owner explicitly authorizes the Devnet deployment.

**Never send either private key to ChatGPT, paste it into a ticket, or commit it to Git.** Keep both JSON keypair files on the owner's machine and restrict their filesystem permissions.

## 1. Find the commit-pinned SBF release

Open the repository's [Build Solana Program workflow](https://github.com/NeonTechno/Solana-Recovers/actions/workflows/build-program.yml). Choose a successful run from `main`. Its release tag is `sbf-<12-character-commit>`, and it contains:

- `rekey_program.so`
- `rekey_program.so.sha256`

The checksum is verified by the deployment script before any transaction is submitted.

## 2. Verify the program keypair locally

Set the paths in your terminal. Do not print the contents of either file:

```bash
export REKEY_PROGRAM_KEYPAIR="$HOME/.config/solana/rekey-program-keypair.json"
export REKEY_DEPLOY_AUTHORITY_KEYPAIR="$HOME/.config/solana/devnet-deploy-authority.json"
export REKEY_PROGRAM_ID="CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS"
```

Confirm only the public address:

```bash
solana address -k "$REKEY_PROGRAM_KEYPAIR"
solana address -k "$REKEY_DEPLOY_AUTHORITY_KEYPAIR"
solana balance "$(solana address -k "$REKEY_DEPLOY_AUTHORITY_KEYPAIR")" --url devnet
```

The first command must print the configured program ID exactly. If it does not, stop. Do not generate a replacement keypair unless the owner has approved changing the program ID before first deployment.

## 3. Deploy the verified artifact

Set the release tag from the successful SBF workflow run, then run:

```bash
export REKEY_SBF_TAG="sbf-0123456789ab" # replace with the real successful run tag
bash scripts/deploy-devnet.sh
```

The script:
1. Verifies the program-ID keypair matches the configured ID.
2. Checks the Devnet payer balance and refuses a zero-balance payer.
3. Downloads the SBF binary and checksum from the public, commit-pinned GitHub release.
4. Verifies the checksum.
5. Displays the target cluster, program ID, payer and rent estimate.
6. Requires the exact confirmation phrase `DEPLOY DEVNET`.
7. Deploys only to Devnet and prints the resulting program information.

It refuses to overwrite an existing program account. An upgrade requires a separate, explicit review and authority decision.

## 4. Verify after deployment

After the CLI reports a program ID and transaction signature:

- Run `solana program show "$REKEY_PROGRAM_ID" --url devnet`.
- Open the program ID in the Solana Devnet Explorer.
- Verify `GET /api/health` reports `programDeployed: true` and `GET /api/ready` returns HTTP 200.
- Run a Devnet smoke test with a dedicated test wallet and test SOL only.
- Record the commit SHA, release tag, artifact checksum, transaction signature, payer address and toolchain versions.

A successful deployment is not an independent security audit. Do not use real funds or deploy to Mainnet.
