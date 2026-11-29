import { test } from "node:test";
import { strict as assert } from "node:assert";
import { eventDiscriminator } from "../solana/read.ts";
import { matchEventDiscriminator } from "../services/rekey.ts";

test("activity decoder recognizes the RecoveryExpired Anchor event", async () => {
  const discriminator = await eventDiscriminator("RecoveryExpired");
  assert.equal(
    await matchEventDiscriminator(Buffer.concat([discriminator, Buffer.alloc(8)])),
    "RecoveryExpired",
  );
});

test("activity decoder recognizes the RecoveryRequestClosed Anchor event", async () => {
  const discriminator = await eventDiscriminator("RecoveryRequestClosed");
  assert.equal(
    await matchEventDiscriminator(Buffer.concat([discriminator, Buffer.alloc(8)])),
    "RecoveryRequestClosed",
  );
});
