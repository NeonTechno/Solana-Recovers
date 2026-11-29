/**
 * ReKey application service layer.
 *
 * Wraps the Solana read layer and turns raw chain state into the shared view
 * types. Everything here is READ-ONLY: it prepares data and instruction plans,
 * it never signs and never submits.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import type { ServerConfig } from "../config.ts";
import { scanWalletHistory, type WalletRiskReport } from "./walletRisk.ts";
import type {
  ActivityEvent,
  RecoveryAction,
  RecoveryPlan,
  RecoveryRequestView,
  ResilienceScore,
  WalletSummary,
} from "../../shared/types.ts";
import {
  PROGRAM_ID,
  decodeRecoveryRequest,
  decodeWalletConfig,
  eventDiscriminator,
  deriveRecoveryRequestPda,
  deriveVaultPda,
  deriveWalletConfigPdaSync,
  readRecoveryRequest,
  readWalletConfig,
  resolveCluster,
  type DecodedRecoveryRequest,
  type DecodedWalletConfig,
} from "../solana/read.ts";
import {
  computeLifelineRewards,
  computeResilienceScore,
  type ScoreInput,
} from "../rewards/engine.ts";

export const REQUEST_GRACE_SECONDS = 7 * 24 * 60 * 60;

/**
 * V-1 abuse bound: the service never scans more nonces than this per wallet.
 * Requests are scanned NEWEST FIRST down to nonce 0, so an ACTIVE request can
 * never be hidden by a response window. The bound keeps a request flood from
 * turning into unbounded RPC work; a matching on-chain pending-request cap is
 * recommended in the report (Anchor program change, out of scope here).
 */
export const MAX_SCAN_REQUESTS = 1024;

export class RekeyError extends Error {
  // Explicit fields instead of TypeScript parameter properties: Node's
  // --experimental-strip-types cannot erase parameter-property syntax.
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, message: string, status: number, details?: unknown) {
    super(message);
    this.name = "RekeyError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface WalletBundle {
  summary: WalletSummary;
  config: DecodedWalletConfig;
  walletConfigPda: PublicKey;
  vaultPda: PublicKey;
  requests: RecoveryRequestView[];
  /**
   * False only when the request scan hit MAX_SCAN_REQUESTS for a wallet with
   * more requests than that; consumers must then surface the truncation
   * instead of presenting the list as complete.
   */
  requestsComplete: boolean;
}

export function toWalletSummary(
  config: DecodedWalletConfig,
  walletConfigPda: PublicKey,
  vaultPda: PublicKey,
  vaultBalanceLamports: number,
): WalletSummary {
  return {
    walletConfig: walletConfigPda.toBase58(),
    vault: vaultPda.toBase58(),
    initialOwner: config.initialOwner.toBase58(),
    owner: config.owner.toBase58(),
    policy: {
      guardians: config.guardians.map((g) => ({ address: g.toBase58() })),
      threshold: config.threshold,
      delaySeconds: config.delaySeconds,
      policyVersion: config.policyVersion,
      nextNonce: config.nextNonce,
      activeRecoveryNonce: config.activeRecoveryNonce,
    },
    vaultBalanceLamports,
    programId: PROGRAM_ID.toBase58(),
    cluster: resolveCluster(),
    mode: "live",
  };
}

export function toRequestView(
  request: DecodedRecoveryRequest,
  threshold: number,
  now: number,
): RecoveryRequestView {
  return {
    request: deriveRecoveryRequestPda(request.walletConfig, request.nonce)[0].toBase58(),
    walletConfig: request.walletConfig.toBase58(),
    newOwner: request.newOwner.toBase58(),
    nonce: request.nonce,
    policyVersion: request.policyVersion,
    createdAt: request.createdAt,
    executeAfter: request.executeAfter,
    expiresAt: request.expiresAt,
    approvals: request.approvals.map((a) => a.toBase58()),
    threshold,
    status: request.status,
    secondsUntilExecutable: request.executeAfter - now,
    mode: "live",
  };
}

export class RekeyService {
  // Explicit field: Node's --experimental-strip-types cannot erase
  // TypeScript parameter-property syntax.
  private readonly connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  async loadWallet(address: string): Promise<WalletBundle> {
    let owner: PublicKey;
    try {
      owner = new PublicKey(address);
    } catch {
      throw new RekeyError("invalid_address", "Not a valid Solana address.", 400);
    }

    // RPC failures must never be misread as "wallet does not exist": a read
    // error is mapped to an explicit 503-class error, while a null account
    // (a genuine read success) stays wallet_not_found.
    let config: DecodedWalletConfig | null;
    try {
      config = await readWalletConfig(this.connection, owner);
    } catch (error) {
      if (error instanceof RekeyError) throw error;
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC is temporarily unavailable. Try again shortly.",
        503,
      );
    }
    if (!config) {
      throw new RekeyError(
        "wallet_not_found",
        "No ReKey wallet is configured for this address.",
        404,
      );
    }

    const [walletConfigPda] = deriveWalletConfigPdaSync(config.initialOwner);
    const [vaultPda] = deriveVaultPda(walletConfigPda);
    let vaultBalanceLamports: number;
    try {
      vaultBalanceLamports = await this.connection.getBalance(vaultPda, "confirmed");
    } catch {
      // A balance of 0 on RPC failure would fabricate "unfunded" state.
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC is temporarily unavailable. Try again shortly.",
        503,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const { views: requests, complete } = await this.loadRequests(config, walletConfigPda, now);

    return {
      summary: toWalletSummary(config, walletConfigPda, vaultPda, vaultBalanceLamports),
      config,
      walletConfigPda,
      vaultPda,
      requests,
      requestsComplete: complete,
    };
  }

  private async loadRequests(
    config: DecodedWalletConfig,
    walletConfigPda: PublicKey,
    now: number,
  ): Promise<{ views: RecoveryRequestView[]; complete: boolean }> {
    // V-1: the original implementation loaded nonces 0..63 only, so newer
    // requests (highest nonces) fell off the end — including active ones.
    // Requests are now scanned NEWEST FIRST down to nonce 0, in batches of 100
    // through getMultipleAccountsInfo (one RPC round trip per batch), bounded
    // by MAX_SCAN_REQUESTS so a request flood cannot create unbounded RPC
    // work. Ordering is deterministic: descending nonce.
    const views: RecoveryRequestView[] = [];
    const BATCH_SIZE = 100;
    let end = config.nextNonce;
    let scanned = 0;
    while (end > 0 && scanned < MAX_SCAN_REQUESTS) {
      const size = Math.min(BATCH_SIZE, MAX_SCAN_REQUESTS - scanned);
      const start = Math.max(0, end - size);
      const nonces: number[] = [];
      for (let nonce = end - 1; nonce >= start; nonce--) nonces.push(nonce);
      const pdas = nonces.map((n) => deriveRecoveryRequestPda(walletConfigPda, n)[0]);
      // No silent swallow: an RPC failure here must not fabricate "no
      // requests exist". loadWallet maps the throw to rpc_unavailable.
      const infos = await this.connection.getMultipleAccountsInfo(pdas, "confirmed");
      for (let i = 0; i < nonces.length; i++) {
        const info = infos[i];
        if (!info || !info.owner.equals(PROGRAM_ID)) continue;
        const request = decodeRecoveryRequest(info.data);
        if (!request) continue;
        views.push(toRequestView(request, config.threshold, now));
      }
      scanned += end - start;
      end = start;
    }
    return { views, complete: end === 0 };
  }

  /**
   * Reads ONE recovery request directly from its PDA instead of scanning the
   * request window. Two RPC calls (config + request) regardless of nextNonce.
   */
  async getRequest(address: string, nonce: number): Promise<RecoveryRequestView> {
    let owner: PublicKey;
    try {
      owner = new PublicKey(address);
    } catch {
      throw new RekeyError("invalid_address", "Not a valid Solana address.", 400);
    }
    if (!Number.isInteger(nonce) || nonce < 0) {
      throw new RekeyError("invalid_nonce", "nonce must be a non-negative integer.", 400);
    }
    const config = await readWalletConfig(this.connection, owner);
    if (!config) {
      throw new RekeyError(
        "wallet_not_found",
        "No ReKey wallet is configured for this address.",
        404,
      );
    }
    const [walletConfigPda] = deriveWalletConfigPdaSync(config.initialOwner);
    let request;
    try {
      request = await readRecoveryRequest(this.connection, walletConfigPda, nonce);
    } catch {
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC is temporarily unavailable. Try again shortly.",
        503,
      );
    }
    if (!request) {
      throw new RekeyError("request_not_found", "No such recovery request.", 404);
    }
    return toRequestView(request, config.threshold, Math.floor(Date.now() / 1000));
  }

  /**
   * Shared readiness probe for the health endpoint and the MCP readiness and
   * health tools. Reports whether the RPC is reachable and whether the ReKey
   * program is actually deployed and executable on the target cluster.
   */
  async readiness(programId: string): Promise<{
    rpcReachable: boolean;
    programDeployed: boolean;
  }> {
    let rpcReachable = false;
    try {
      await this.connection.getSlot("confirmed");
      rpcReachable = true;
    } catch {
      rpcReachable = false;
    }
    let programDeployed = false;
    if (rpcReachable) {
      try {
        const info = await this.connection.getAccountInfo(new PublicKey(programId), "confirmed");
        programDeployed = info !== null && info.executable;
      } catch {
        programDeployed = false;
      }
    }
    return { rpcReachable, programDeployed };
  }

  /**
   * V-rewards: the rent-exempt minimum for the vault account. A freshly
   * initialized vault holds exactly this much, funded by the account rent —
   * that is NOT user funding and must not award Proof of Life.
   */
  async vaultRentFloor(): Promise<number> {
    try {
      return await this.connection.getMinimumBalanceForRentExemption(0, "confirmed");
    } catch {
      return 890_880;
    }
  }

  async scoreInput(bundle: WalletBundle): Promise<ScoreInput> {
    const now = Math.floor(Date.now() / 1000);
    const active = bundle.requests.find(
      (r) => r.status === "Pending" || r.status === "Approved",
    );
    return {
      policy: bundle.summary.policy,
      hasActiveRequest: Boolean(active),
      // V-rewards: only SOL beyond the vault's rent-exempt minimum counts as
      // user funding. Rent-funded accounts no longer award Proof of Life.
      vaultFundedBeyondRent:
        bundle.summary.vaultBalanceLamports > (await this.vaultRentFloor()),
      policyUpdatedAt: 0,
      now,
    };
  }

  async score(bundle: WalletBundle): Promise<ResilienceScore> {
    return computeResilienceScore(await this.scoreInput(bundle));
  }

  async rewards(bundle: WalletBundle, streakDays = 0) {
    return computeLifelineRewards(await this.scoreInput(bundle), streakDays);
  }

  /**
   * Builds an UNSIGNED instruction plan. The caller (the frontend) hands this to
   * the wallet adapter. This method never signs and never submits.
   */
  async buildPlan(
    address: string,
    action: RecoveryAction,
    args: {
      newOwner?: string;
      nonce?: number;
      actor?: string;
      guardians?: string[];
      threshold?: number;
      delaySeconds?: number;
      amount?: number;
      recipient?: string;
    },
  ): Promise<RecoveryPlan> {
    // AR-03: `initialize_wallet` targets a wallet that does not exist yet, so
    // there is nothing to look up. Every other action reads the live config.
    const needsExistingWallet = action !== "initialize_wallet";
    const bundle = needsExistingWallet ? await this.loadWallet(address) : null;
    const config = bundle?.config;
    const walletConfigPda = bundle?.walletConfigPda;
    const now = Math.floor(Date.now() / 1000);
    const warnings: string[] = [];

    // AR-02: `address` is the WALLET LOOKUP KEY (the initial owner, which is the
    // PDA seed). `actor` is the PUBLIC KEY EXPECTED TO SIGN. They are different
    // roles: a guardian approving a request is not the initial owner, and the
    // current owner after a completed recovery is not the initial owner either.
    // Defaulting the actor to the address preserves the original single-role
    // behaviour for wallets that have never recovered.
    const actor = args.actor ?? address;
    if (args.actor !== undefined) {
      try {
        new PublicKey(args.actor);
      } catch {
        throw new RekeyError("invalid_address", "actor is not a valid address.", 400);
      }
    }

    const base = {
      mode: "live" as const,
      action,
      programId: PROGRAM_ID.toBase58(),
      // AR-02 / architecture review: a 200 from this endpoint means the action
      // is well-formed, never that the program will accept it.
      advisoryOnly: true as const,
    };

    // Every action other than `initialize_wallet` operates on an existing
    // wallet, so the config and PDA are guaranteed at this point.
    if (action !== "initialize_wallet" && (!config || !walletConfigPda)) {
      throw new RekeyError(
        "wallet_not_found",
        "No ReKey wallet is configured for this address.",
        404,
      );
    }
    // TypeScript cannot carry the narrowing into each switch arm, so the
    // non-null assertions are made explicit here.
    const liveConfig = config!;
    const liveWalletConfigPda = walletConfigPda!;
    const liveBundle = bundle!;

    switch (action) {
      case "initialize_wallet": {
        // AR-03: the program supports initializing a wallet; the contract's
        // action enum omitted it, so the action was unreachable through the API.
        // The owner signs and pays for the account, so the actor IS the owner
        // and the wallet does not exist yet - there is nothing to look up.
        if (!args.guardians || !Array.isArray(args.guardians) || args.guardians.length === 0) {
          throw new RekeyError(
            "missing_argument",
            "guardians is required to initialize a wallet.",
            400,
          );
        }
        if (args.threshold === undefined || !Number.isInteger(args.threshold)) {
          throw new RekeyError("missing_argument", "threshold is required.", 400);
        }
        if (args.delaySeconds === undefined || !Number.isInteger(args.delaySeconds)) {
          throw new RekeyError("missing_argument", "delaySeconds is required.", 400);
        }
        const guardians: PublicKey[] = [];
        for (const g of args.guardians) {
          try {
            guardians.push(new PublicKey(g));
          } catch {
            throw new RekeyError("invalid_address", `Guardian ${g} is not a valid address.`, 400);
          }
        }
        if (guardians.length !== new Set(guardians.map((g) => g.toBase58())).size) {
          throw new RekeyError("duplicate_guardian", "Guardians must be distinct.", 400);
        }
        if (args.threshold < 1 || args.threshold > guardians.length) {
          throw new RekeyError(
            "invalid_threshold",
            "threshold must be between 1 and the number of guardians.",
            400,
          );
        }
        if (guardians.some((g) => g.toBase58() === actor)) {
          throw new RekeyError(
            "owner_as_guardian",
            "The owner cannot also be a guardian.",
            400,
          );
        }
        const walletConfigPda = deriveWalletConfigPdaSync(new PublicKey(actor))[0];
        const vaultPda = deriveVaultPda(walletConfigPda)[0];
        warnings.push(
          "Initializing a wallet creates two accounts and transfers SOL to the vault. The owner must pay.",
        );
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: walletConfigPda.toBase58(),
            vault: vaultPda.toBase58(),
            owner: actor,
          },
          args: {
            guardians: guardians.map((g) => g.toBase58()),
            threshold: args.threshold,
            delaySeconds: args.delaySeconds,
          },
          description: `Initialize the ReKey wallet owned by ${actor}`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "update_recovery_policy": {
        // AR-03: the program supports updating the guardian policy; the
        // contract's action enum omitted it.
        if (!args.guardians || !Array.isArray(args.guardians) || args.guardians.length === 0) {
          throw new RekeyError(
            "missing_argument",
            "guardians is required to update the policy.",
            400,
          );
        }
        if (args.threshold === undefined || !Number.isInteger(args.threshold)) {
          throw new RekeyError("missing_argument", "threshold is required.", 400);
        }
        if (args.delaySeconds === undefined || !Number.isInteger(args.delaySeconds)) {
          throw new RekeyError("missing_argument", "delaySeconds is required.", 400);
        }
        const guardians: PublicKey[] = [];
        for (const g of args.guardians) {
          try {
            guardians.push(new PublicKey(g));
          } catch {
            throw new RekeyError("invalid_address", `Guardian ${g} is not a valid address.`, 400);
          }
        }
        if (guardians.length !== new Set(guardians.map((g) => g.toBase58())).size) {
          throw new RekeyError("duplicate_guardian", "Guardians must be distinct.", 400);
        }
        if (args.threshold < 1 || args.threshold > guardians.length) {
          throw new RekeyError(
            "invalid_threshold",
            "threshold must be between 1 and the number of guardians.",
            400,
          );
        }
        if (guardians.some((g) => g.toBase58() === liveConfig.owner.toBase58())) {
          throw new RekeyError(
            "owner_as_guardian",
            "The owner cannot also be a guardian.",
            400,
          );
        }
        if (actor !== liveConfig.owner.toBase58()) {
          throw new RekeyError(
            "unauthorized",
            "Only the wallet owner can update the recovery policy.",
            409,
          );
        }
        warnings.push(
          "Changing the policy increments the policy version and invalidates every pending recovery request.",
        );
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            owner: actor,
          },
          args: {
            guardians: guardians.map((g) => g.toBase58()),
            threshold: args.threshold,
            delaySeconds: args.delaySeconds,
          },
          description: "Update the guardian set, threshold and recovery delay",
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "withdraw_sol": {
        // AR-03: the program supports an owner-authorised SOL withdrawal.
        if (args.amount === undefined || !Number.isInteger(args.amount) || args.amount <= 0) {
          throw new RekeyError(
            "missing_argument",
            "amount is required and must be a positive integer.",
            400,
          );
        }
        if (actor !== liveConfig.owner.toBase58()) {
          throw new RekeyError(
            "unauthorized",
            "Only the wallet owner can withdraw from the vault.",
            409,
          );
        }
        if (args.recipient !== undefined) {
          try {
            new PublicKey(args.recipient);
          } catch {
            throw new RekeyError("invalid_address", "recipient is not a valid address.", 400);
          }
        }
        const vaultPda = deriveVaultPda(liveWalletConfigPda)[0];
        warnings.push(
          "The program preserves the vault rent floor, so the withdrawal may be slightly less than requested.",
        );
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            vault: vaultPda.toBase58(),
            owner: actor,
            recipient: args.recipient ?? actor,
          },
          args: { amount: args.amount, recipient: args.recipient ?? actor },
          description: `Withdraw ${args.amount} lamports from the vault to ${args.recipient ?? actor}`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "initiate": {
        if (!args.newOwner) {
          throw new RekeyError(
            "missing_argument",
            "newOwner is required to initiate a recovery.",
            400,
          );
        }
        let newOwner: PublicKey;
        try {
          newOwner = new PublicKey(args.newOwner);
        } catch {
          throw new RekeyError("invalid_address", "newOwner is not a valid address.", 400);
        }
        if (newOwner.equals(liveConfig.owner)) {
          throw new RekeyError("same_owner", "The new owner matches the current owner.", 409);
        }
        const requestPda = deriveRecoveryRequestPda(liveWalletConfigPda, liveConfig.nextNonce)[0];
        if (!liveConfig.guardians.some((g) => g.toBase58() === actor)) {
          throw new RekeyError(
            "unauthorized",
            "Only a registered guardian can initiate a recovery request.",
            409,
          );
        }
        if (liveConfig.guardians.some((guardian) => guardian.equals(newOwner))) {
          throw new RekeyError(
            "owner_is_guardian",
            "The proposed new owner is a registered guardian. Choose a different owner or update the guardian policy first.",
            409,
          );
        }
        if (liveConfig.activeRecoveryNonce !== null) {
          throw new RekeyError(
            "recovery_already_active",
            "Recovery request nonce " + liveConfig.activeRecoveryNonce + " is still active. Cancel it, execute it, or let it expire before starting another.",
            409,
          );
        }
        warnings.push(
          `The request will be bound to policy version ${liveConfig.policyVersion}. Changing the policy invalidates it.`,
        );
        warnings.push(
          `Recovery will not be executable until ${liveConfig.delaySeconds} seconds after creation.`,
        );
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: requestPda.toBase58(),
            initiator: actor,
          },
          args: { newOwner: newOwner.toBase58() },
          description: `Guardian initiates a recovery request to ${newOwner.toBase58()}`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "approve": {
        const nonce = args.nonce;
        if (nonce === undefined || !Number.isInteger(nonce)) {
          throw new RekeyError("missing_argument", "nonce is required.", 400);
        }
        const request = liveBundle.requests.find((r) => r.nonce === nonce);
        if (!request) {
          throw new RekeyError("request_not_found", "No such recovery request.", 404);
        }
        if (request.status !== "Pending") {
          throw new RekeyError(
            "invalid_state",
            `This request is ${request.status} and can no longer be approved.`,
            409,
          );
        }
        if (request.policyVersion !== liveConfig.policyVersion) {
          throw new RekeyError(
            "stale_policy",
            "This request was created under an older guardian policy.",
            409,
          );
        }
        if (request.approvals.includes(actor)) {
          throw new RekeyError(
            "duplicate_approval",
            "This guardian has already approved the request.",
            409,
          );
        }
        if (!liveConfig.guardians.some((g) => g.toBase58() === actor)) {
          throw new RekeyError(
            "unauthorized",
            "Only a registered guardian can approve a recovery request.",
            409,
          );
        }
        if (request.approvals.length >= liveConfig.threshold) {
          warnings.push("The approval threshold has already been reached.");
        }
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: request.request,
            guardian: actor,
          },
          args: { nonce },
          description: `Guardian approves recovery request #${nonce}`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "cancel": {
        const nonce = args.nonce;
        if (nonce === undefined || !Number.isInteger(nonce)) {
          throw new RekeyError("missing_argument", "nonce is required.", 400);
        }
        const request = liveBundle.requests.find((r) => r.nonce === nonce);
        if (!request) {
          throw new RekeyError("request_not_found", "No such recovery request.", 404);
        }
        if (request.status !== "Pending" && request.status !== "Approved") {
          throw new RekeyError(
            "invalid_state",
            `This request is ${request.status} and can no longer be cancelled.`,
            409,
          );
        }
        if (now >= request.executeAfter) {
          throw new RekeyError(
            "timelock_elapsed",
            "The timelock has elapsed; cancellation is no longer available.",
            409,
          );
        }
        if (liveConfig.owner.toBase58() !== actor) {
          throw new RekeyError(
            "unauthorized",
            "Only the current wallet owner can cancel a recovery request.",
            409,
          );
        }
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: request.request,
            owner: actor,
          },
          args: { nonce },
          description: `Owner cancels recovery request #${nonce}`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "execute": {
        const nonce = args.nonce;
        if (nonce === undefined || !Number.isInteger(nonce)) {
          throw new RekeyError("missing_argument", "nonce is required.", 400);
        }
        const request = liveBundle.requests.find((r) => r.nonce === nonce);
        if (!request) {
          throw new RekeyError("request_not_found", "No such recovery request.", 404);
        }
        if (request.status !== "Approved") {
          throw new RekeyError(
            "threshold_not_reached",
            `This request is ${request.status}; it cannot be executed.`,
            409,
          );
        }
        if (request.policyVersion !== liveConfig.policyVersion) {
          throw new RekeyError(
            "stale_policy",
            "This request was created under an older guardian policy.",
            409,
          );
        }
        if (now < request.executeAfter) {
          warnings.push(
            `The timelock is still active for another ${request.executeAfter - now} seconds. The program will reject this transaction until it elapses.`,
          );
        }
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: request.request,
          },
          args: { nonce },
          description: `Execute recovery request #${nonce}, changing the owner to ${request.newOwner}`,
          requiresSignatureFrom: "any account (permissionless once approved and unlocked)",
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "expire": {
        const nonce = args.nonce;
        if (nonce === undefined || !Number.isInteger(nonce)) {
          throw new RekeyError("missing_argument", "nonce is required.", 400);
        }
        const request = liveBundle.requests.find((r) => r.nonce === nonce);
        if (!request) {
          throw new RekeyError("request_not_found", "No such recovery request.", 404);
        }
        if (request.status !== "Pending" && request.status !== "Approved") {
          throw new RekeyError(
            "invalid_state",
            `This request is ${request.status} and is already final.`,
            409,
          );
        }
        if (now <= request.expiresAt) {
          throw new RekeyError(
            "not_expired",
            "This request has not expired yet.",
            409,
          );
        }
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: request.request,
          },
          args: { nonce },
          description: `Mark recovery request #${nonce} as expired`,
          requiresSignatureFrom: "any account (permissionless)",
          warnings,
          advisoryWarnings: warnings,
        };
      }

      case "close_recovery_request": {
        const nonce = args.nonce;
        if (nonce === undefined || !Number.isInteger(nonce) || nonce < 0) {
          throw new RekeyError("missing_argument", "nonce is required and must be non-negative.", 400);
        }
        const request = liveBundle.requests.find((r) => r.nonce === nonce);
        if (!request) {
          throw new RekeyError("request_not_found", "No such recovery request.", 404);
        }
        if (request.status !== "Cancelled" && request.status !== "Executed" && request.status !== "Expired") {
          throw new RekeyError(
            "invalid_state",
            "Only a cancelled, executed, or expired recovery request can be closed.",
            409,
          );
        }
        if (liveConfig.owner.toBase58() !== actor) {
          throw new RekeyError(
            "unauthorized",
            "Only the current wallet owner can close a terminal recovery request and reclaim its rent.",
            409,
          );
        }
        warnings.push("Closing this terminal request is permanent; its rent is refunded to the current wallet owner.");
        return {
          ...base,
          advisoryOnly: true as const,
          accounts: {
            walletConfig: liveWalletConfigPda.toBase58(),
            recoveryRequest: request.request,
            owner: actor,
          },
          args: { nonce },
          description: `Close terminal recovery request #${nonce} and reclaim its rent`,
          requiresSignatureFrom: actor,
          warnings,
          advisoryWarnings: warnings,
        };
      }

      default:
        throw new RekeyError("unknown_action", "Unknown recovery action.", 400);
    }
  }


  /** Public wallet-history risk scan. Read-only; Firecrawl only enriches unknown program IDs. */
  async scanWalletRisk(address: string, limit = 40, config: ServerConfig): Promise<WalletRiskReport> {
    let owner: PublicKey;
    try {
      owner = new PublicKey(address);
    } catch {
      throw new RekeyError("invalid_address", "Not a valid Solana address.", 400);
    }
    try {
      return await scanWalletHistory(this.connection, owner, limit, config);
    } catch {
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC could not complete the wallet risk scan. Try again shortly.",
        503,
      );
    }
  }

  /**
   * Activity is reconstructed from the transaction history of the wallet's
   * PDAs and decoded from program logs. Read-only.
   *
   * V-2: signature history for every relevant PDA is fetched in parallel, and
   * the transactions themselves are fetched with a bounded parallel batch,
   * instead of one sequential RPC round trip per signature.
   */
  async activity(address: string, limit = 50): Promise<ActivityEvent[]> {
    const bundle = await this.loadWallet(address);
    const max = Math.min(Math.max(limit, 1), 100);

    const pdas: PublicKey[] = [bundle.walletConfigPda, bundle.vaultPda];
    for (const request of bundle.requests.slice(0, max)) {
      try {
        pdas.push(new PublicKey(request.request));
      } catch {
        continue;
      }
    }
    // Partial results are never presented as complete history: a failed
    // signature fetch rejects the whole activity read (rpc_unavailable)
    // instead of silently dropping events.
    const settledHistories = await Promise.allSettled(
      pdas.map((pda) => this.connection.getSignaturesForAddress(pda, { limit: max })),
    );
    if (settledHistories.some((entry) => entry.status === "rejected")) {
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC is temporarily unavailable. Activity may be incomplete, so nothing is shown rather than a partial history.",
        503,
      );
    }
    const seen = new Set<string>();
    const signatures: string[] = [];
    for (const settled of settledHistories) {
      if (settled.status !== "fulfilled") continue;
      for (const entry of settled.value) {
        if (!seen.has(entry.signature)) {
          seen.add(entry.signature);
          signatures.push(entry.signature);
        }
      }
    }

    const limited = signatures.slice(0, max);
    // Bounded parallel fetch: at most TRANSACTION_BATCH_SIZE getTransaction
    // calls in flight, instead of one per signature all at once.
    const TRANSACTION_BATCH_SIZE = 10;
    const parsed: Array<ActivityEvent | null> = [];
    for (let i = 0; i < limited.length; i += TRANSACTION_BATCH_SIZE) {
      const batch = limited.slice(i, i + TRANSACTION_BATCH_SIZE);
      parsed.push(...(await Promise.all(batch.map((s) => this.parseTransaction(s)))));
    }
    const events = parsed.filter((e): e is ActivityEvent => e !== null);
    events.sort((a, b) => (b.blockTime ?? 0) - (a.blockTime ?? 0));
    return events;
  }

  private async parseTransaction(signature: string): Promise<ActivityEvent | null> {
    let tx;
    try {
      tx = await this.connection.getTransaction(signature, {
        maxSupportedTransactionVersion: 0,
        commitment: "confirmed",
      });
    } catch {
      // A fetch ERROR is not the same as "transaction not found": fail the
      // activity read instead of silently dropping the event.
      throw new RekeyError(
        "rpc_unavailable",
        "The Solana RPC is temporarily unavailable. Activity may be incomplete, so nothing is shown rather than a partial history.",
        503,
      );
    }
    if (!tx) return null;

    const logs = tx.meta?.logMessages ?? [];
    const blockTime = tx.blockTime ?? null;

    for (const log of logs) {
      if (!log.startsWith("Program data:")) continue;
      const match = /Program data: (.*)/.exec(log);
      if (!match) continue;
      const base64 = match[1];
      const raw = Buffer.from(base64, "base64");

      // V-4: prefer IDL-style Anchor event discriminators. The first 8 bytes
      // of an Anchor event payload are sha256("event:<Name>")[..8]. A match
      // means the event identity is VERIFIED against the Anchor layout, not
      // scraped from a log line.
      const known = await matchEventDiscriminator(raw);
      if (known) {
        return {
          signature,
          type: EVENT_TYPES[known],
          blockTime,
          description: describeEvent(known, base64),
          data: { raw: base64.slice(0, 64) },
          verified: true,
        };
      }

      // Fall back to the log-line heuristic. This is INFERRED data: the event
      // name is guessed from the surrounding "Program log:" lines, not decoded
      // from the payload. It is flagged so clients never present it as
      // verified on-chain data.
      const name = detectEventName(logs);
      if (!name) continue;
      const type = EVENT_TYPES[name];
      if (!type) continue;
      return {
        signature,
        type,
        blockTime,
        description: `Inferred from program logs (unverified): ${describeEvent(name, base64)}`,
        data: { raw: base64.slice(0, 64) },
        verified: false,
      };
    }
    return null;
  }
}

/** V-4: cached Anchor event discriminators for IDL-style payload matching. */
const EVENT_DISCRIMINATORS: Array<{ name: string; discriminator: Buffer }> = [];
let discriminatorsLoaded = false;

async function loadEventDiscriminators(): Promise<void> {
  if (discriminatorsLoaded) return;
  for (const name of EVENT_NAMES) {
    EVENT_DISCRIMINATORS.push({ name, discriminator: await eventDiscriminator(name) });
  }
  discriminatorsLoaded = true;
}

/**
 * V-4: returns the Anchor event name when the payload starts with a known
 * event discriminator, or null when the event identity cannot be verified.
 */
export async function matchEventDiscriminator(raw: Buffer): Promise<string | null> {
  if (raw.length < 8) return null;
  await loadEventDiscriminators();
  for (const entry of EVENT_DISCRIMINATORS) {
    if (raw.subarray(0, 8).equals(entry.discriminator)) return entry.name;
  }
  return null;
}

const EVENT_NAMES = [
  "WalletInitialized",
  "RecoveryPolicyUpdated",
  "RecoveryInitiated",
  "GuardianApproved",
  "RecoveryCancelled",
  "RecoveryExecuted",
  "RecoveryExpired",
  "RecoveryRequestClosed",
  "SolWithdrawn",
] as const;

const EVENT_TYPES: Record<string, ActivityEvent["type"]> = {
  WalletInitialized: "wallet_initialized",
  RecoveryPolicyUpdated: "policy_updated",
  RecoveryInitiated: "recovery_initiated",
  GuardianApproved: "guardian_approved",
  RecoveryCancelled: "recovery_cancelled",
  RecoveryExecuted: "recovery_executed",
  RecoveryExpired: "recovery_expired",
  RecoveryRequestClosed: "recovery_request_closed",
  SolWithdrawn: "sol_withdrawn",
};

function detectEventName(logs: string[]): string | null {
  for (let i = logs.length - 1; i >= 0; i--) {
    for (const name of EVENT_NAMES) {
      if (logs[i].includes(name)) return name;
    }
  }
  return null;
}

function describeEvent(name: string, base64: string): string {
  switch (name) {
    case "WalletInitialized":
      return "Wallet configuration created";
    case "RecoveryPolicyUpdated":
      return "Guardian policy updated";
    case "RecoveryInitiated":
      return "Recovery request initiated";
    case "GuardianApproved":
      return "Guardian approved a recovery request";
    case "RecoveryCancelled":
      return "Recovery request cancelled by the owner";
    case "RecoveryExecuted":
      return "Recovery executed — wallet owner changed";
    case "RecoveryExpired":
      return "Recovery request expired";
    case "RecoveryRequestClosed":
      return "Terminal recovery request closed and rent reclaimed";
    case "SolWithdrawn":
      return "SOL withdrawn from the vault";
    default:
      return base64.slice(0, 24);
  }
}
