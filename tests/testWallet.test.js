import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  DESIGNATED_TEST_WALLET_ADDRESS,
  readDesignatedTestWalletBalance,
} from "../src/testWallet.ts";

test("designated test identity is a valid public key and reads confirmed Devnet balance only", async () => {
  const publicKey = new PublicKey(DESIGNATED_TEST_WALLET_ADDRESS);
  assert.equal(publicKey.toBase58(), DESIGNATED_TEST_WALLET_ADDRESS);
  assert.equal(publicKey.toBytes().length, 32);

  let observedAddress = "";
  let observedCommitment = "";
  const lamports = await readDesignatedTestWalletBalance({
    async getBalance(address, commitment) {
      observedAddress = address.toBase58();
      observedCommitment = commitment;
      return 1_234_000_000;
    },
  });

  assert.equal(observedAddress, DESIGNATED_TEST_WALLET_ADDRESS);
  assert.equal(observedCommitment, "confirmed");
  assert.equal(lamports, 1_234_000_000);
});

test("rejects malformed RPC balance values", async () => {
  await assert.rejects(
    readDesignatedTestWalletBalance({ async getBalance() { return Number.NaN; } }),
    /invalid SOL balance/i,
  );
  await assert.rejects(
    readDesignatedTestWalletBalance({ async getBalance() { return -1; } }),
    /invalid SOL balance/i,
  );
});