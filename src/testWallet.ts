import { PublicKey, type Connection } from "@solana/web3.js";

export const DESIGNATED_TEST_WALLET_ADDRESS = "5YoqB2TRQTyiRehGMskDXBqChEAegZJoea7fP45wB1nh";

export async function readDesignatedTestWalletBalance(
  connection: Pick<Connection, "getBalance">,
): Promise<number> {
  const publicKey = new PublicKey(DESIGNATED_TEST_WALLET_ADDRESS);
  const lamports = await connection.getBalance(publicKey, "confirmed");
  if (!Number.isSafeInteger(lamports) || lamports < 0) {
    throw new Error("Devnet RPC returned an invalid SOL balance.");
  }
  return lamports;
}