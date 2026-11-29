import { createHash } from "node:crypto";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { PublicKey } from "@solana/web3.js";
import {
  decodeRecoveryRequest,
  decodeWalletConfig,
  RECOVERY_REQUEST_SPACE,
  WALLET_CONFIG_SPACE,
} from "../solana/read.ts";

const owner = new PublicKey(new Uint8Array(32).fill(1));
const guardian = new PublicKey(new Uint8Array(32).fill(2));
const newOwner = new PublicKey(new Uint8Array(32).fill(3));
const discriminator = (name: string) => createHash("sha256").update("account:" + name).digest().subarray(0, 8);

function walletConfigBuffer(activeNonce: number | null): Buffer {
  const data = Buffer.alloc(WALLET_CONFIG_SPACE);
  let offset = 0;
  discriminator("WalletConfig").copy(data, offset); offset += 8;
  owner.toBuffer().copy(data, offset); offset += 32;
  owner.toBuffer().copy(data, offset); offset += 32;
  data.writeUInt32LE(1, offset); offset += 4;
  guardian.toBuffer().copy(data, offset); offset += 32;
  data.writeUInt8(1, offset); offset += 1;
  data.writeBigInt64LE(3600n, offset); offset += 8;
  data.writeBigUInt64LE(4n, offset); offset += 8;
  if (activeNonce === null) {
    data.writeUInt8(0, offset); offset += 1;
  } else {
    data.writeUInt8(1, offset); offset += 1;
    data.writeBigUInt64LE(BigInt(activeNonce), offset); offset += 8;
  }
  data.writeBigUInt64LE(7n, offset); offset += 8;
  data.writeUInt8(255, offset);
  return data;
}

function recoveryRequestBuffer(): Buffer {
  const data = Buffer.alloc(RECOVERY_REQUEST_SPACE);
  let offset = 0;
  discriminator("RecoveryRequest").copy(data, offset); offset += 8;
  owner.toBuffer().copy(data, offset); offset += 32;
  newOwner.toBuffer().copy(data, offset); offset += 32;
  data.writeBigUInt64LE(4n, offset); offset += 8;
  data.writeBigUInt64LE(7n, offset); offset += 8;
  data.writeBigInt64LE(1000n, offset); offset += 8;
  data.writeBigInt64LE(4600n, offset); offset += 8;
  data.writeBigInt64LE(10000n, offset); offset += 8;
  data.writeUInt32LE(1, offset); offset += 4;
  guardian.toBuffer().copy(data, offset); offset += 32;
  data.writeUInt8(1, offset); offset += 1;
  data.writeUInt8(255, offset);
  return data;
}

test("WalletConfig decoder reads the Borsh None active nonce layout", () => {
  const decoded = decodeWalletConfig(walletConfigBuffer(null));
  assert.ok(decoded);
  assert.equal(decoded.activeRecoveryNonce, null);
  assert.equal(decoded.nextNonce, 4);
  assert.equal(decoded.policyVersion, 7);
  assert.equal(decoded.guardians[0].toBase58(), guardian.toBase58());
});

test("WalletConfig decoder reads the Borsh Some active nonce layout", () => {
  const decoded = decodeWalletConfig(walletConfigBuffer(3));
  assert.ok(decoded);
  assert.equal(decoded.activeRecoveryNonce, 3);
  assert.equal(decoded.policyVersion, 7);
});

test("WalletConfig decoder rejects bad discriminators, option tags and guardian bounds", () => {
  const wrongDiscriminator = walletConfigBuffer(null);
  wrongDiscriminator[0] ^= 0xff;
  assert.equal(decodeWalletConfig(wrongDiscriminator), null);

  const badOption = walletConfigBuffer(null);
  const optionOffset = 8 + 32 + 32 + 4 + 32 + 1 + 8 + 8;
  badOption.writeUInt8(2, optionOffset);
  assert.equal(decodeWalletConfig(badOption), null);

  const tooMany = walletConfigBuffer(null);
  tooMany.writeUInt32LE(6, 8 + 32 + 32);
  assert.equal(decodeWalletConfig(tooMany), null);
});

test("RecoveryRequest decoder validates its discriminator and state fields", () => {
  const decoded = decodeRecoveryRequest(recoveryRequestBuffer());
  assert.ok(decoded);
  assert.equal(decoded.nonce, 4);
  assert.equal(decoded.policyVersion, 7);
  assert.equal(decoded.status, "Approved");
  assert.equal(decoded.approvals.length, 1);

  const malformed = recoveryRequestBuffer();
  malformed[0] ^= 0xff;
  assert.equal(decodeRecoveryRequest(malformed), null);
});
