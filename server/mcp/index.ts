/**
 * ReKey MCP Gateway.
 *
 * Transport: stdio. Implements the official MCP TypeScript SDK.
 *
 * SECURITY: every tool is READ-ONLY. There is deliberately no tool that signs,
 * submits, approves, cancels or executes anything. An AI agent can inspect a
 * wallet's recovery posture; it cannot change it.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  RecoveryAction,
  RecoveryRequestView,
  WalletSummary,
} from "../../shared/types.ts";
import { loadConfig, type ServerConfig } from "../config.ts";
import { createConnection } from "../solana/read.ts";
import { RekeyError, RekeyService } from "../services/rekey.ts";
import { getNetworkIntel } from "../services/networkIntel.ts";
import { createLogger, describeError } from "../observability/logger.ts";
import { incrementCounter, observeLatency } from "../observability/metrics.ts";

export const TOOLS = [
  {
    name: "rekey_get_wallet",
    description:
      "Read a ReKey wallet's configuration, guardian policy and vault balance. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        address: {
          type: "string",
          description: "Base58 Solana address of the wallet's initial owner.",
        },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_get_recovery_request",
    description:
      "Read one recovery request by nonce, including approvals, timelock and expiry. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
        nonce: { type: "integer", description: "Recovery request nonce." },
      },
      required: ["address", "nonce"],
    },
  },
  {
    name: "rekey_list_guardians",
    description: "List the guardians, threshold, delay and policy version of a ReKey wallet.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_get_activity",
    description: "List recent on-chain recovery events for a ReKey wallet. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
        limit: { type: "integer", description: "Maximum events (default 50, max 100)." },
      },
      required: ["address"],
    },
  },

  {
    name: "rekey_scan_wallet_risk",
    description:
      "Scan recent public Solana wallet transactions for potentially sensitive token authority changes, account closures, unsolicited token receipts and unfamiliar programs. Firecrawl may enrich unfamiliar program IDs with unverified web references. Read-only and advisory; never signs or submits.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana wallet address to scan." },
        limit: { type: "integer", description: "Recent transactions to inspect (default 40, maximum 50)." },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_get_health",
    description: "Report service health: cluster, program id, RPC reachability and AI configuration.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "rekey_get_resilience_score",
    description:
      "Compute the deterministic resilience score (0-100) and its contributing factors.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_get_rewards",
    description: "List the Lifeline Rewards for a wallet along with its resilience score.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_get_wallet_health",
    description:
      "Combined agent-friendly summary: wallet, policy, active request, score and recommendations.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
      },
      required: ["address"],
    },
  },
  {
    name: "rekey_preflight_action",
    description:
      "Preflight (simulate) a ReKey recovery action: validates arguments against live on-chain state and returns the unsigned, advisoryOnly plan. Read-only: nothing is signed or submitted, and only the user's own wallet can sign the returned plan.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the wallet's initial owner." },
        action: {
          type: "string",
          enum: [
            "initialize_wallet",
            "update_recovery_policy",
            "initiate",
            "approve",
            "cancel",
            "execute",
            "expire",
            "close_recovery_request",
            "withdraw_sol",
          ],
          description: "The program instruction to preflight.",
        },
        actor: { type: "string", description: "Public key expected to sign the transaction." },
        nonce: { type: "integer", description: "Recovery request nonce, for approve/cancel/execute/expire." },
        newOwner: { type: "string", description: "New owner address, for initiate." },
        guardians: { type: "array", items: { type: "string" }, description: "Guardian addresses, for initialize_wallet / update_recovery_policy." },
        threshold: { type: "integer", description: "Approval threshold, for initialize_wallet / update_recovery_policy." },
        delaySeconds: { type: "integer", description: "Timelock in seconds, for initialize_wallet / update_recovery_policy." },
        amount: { type: "integer", description: "Lamports, for withdraw_sol." },
        recipient: { type: "string", description: "Recipient, for withdraw_sol." },
      },
      required: ["address", "action"],
    },
  },
  {
    name: "rekey_propose_transaction",
    description:
      "Build an unsigned transaction proposal for a ReKey instruction after validating the requested action against live on-chain state. Returns an advisoryOnly plan for the user's wallet to review and sign. This tool never signs or submits.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "Base58 Solana address of the initial owner." },
        action: {
          type: "string",
          enum: [
            "initialize_wallet",
            "update_recovery_policy",
            "initiate",
            "approve",
            "cancel",
            "execute",
            "expire",
            "close_recovery_request",
            "withdraw_sol",
          ],
          description: "The program instruction to propose.",
        },
        actor: { type: "string", description: "Public key expected to sign the transaction." },
        nonce: { type: "integer", description: "Recovery request nonce, for approve/cancel/execute/expire." },
        newOwner: { type: "string", description: "New owner address, for initiate." },
        guardians: { type: "array", items: { type: "string" }, description: "Guardian addresses, for initialize_wallet / update_recovery_policy." },
        threshold: { type: "integer", description: "Approval threshold, for initialize_wallet / update_recovery_policy." },
        delaySeconds: { type: "integer", description: "Timelock in seconds, for initialize_wallet / update_recovery_policy." },
        amount: { type: "integer", description: "Lamports, for withdraw_sol." },
        recipient: { type: "string", description: "Recipient, for withdraw_sol." },
      },
      required: ["address", "action"],
    },
  },
  {
    name: "rekey_get_service_readiness",
    description:
      "Readiness probe for agents: cluster, program id, RPC reachability and whether the ReKey program is actually deployed on that cluster. Read-only.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "rekey_get_network_status",
    description:
      "Advisory Solana network status scraped from the public status page via Firecrawl. THIRD-PARTY data, not protocol state; may be stale and is unavailable without a configured Firecrawl key. Read-only.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
] as const;

export interface McpOptions {
  config?: ServerConfig;
  connection?: Connection;
}

export function createMcpServer(options: McpOptions = {}): {
  server: Server;
  service: RekeyService;
  config: ServerConfig;
} {
  const config = options.config ?? loadConfig();
  const connection = options.connection ?? createConnection();
  const service = new RekeyService(connection);
  const logger = createLogger("rekey-mcp", config.cluster);

  const server = new Server(
    { name: "rekey-mcp-gateway", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    const startedAt = Date.now();

    try {
      const result = await dispatch(name, args, service, config);
      observeLatency(`mcp:${name}`, Date.now() - startedAt);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      observeLatency(`mcp:${name}`, Date.now() - startedAt);
      return toToolErrorResult(name, error, logger);
    }
  });

  return { server, service, config };
}

export async function dispatch(
  name: string,
  args: Record<string, unknown>,
  service: RekeyService,
  config: ServerConfig,
): Promise<unknown> {
  switch (name) {
    case "rekey_get_wallet": {
      const address = requireString(args, "address");
      const bundle = await service.loadWallet(address);
      return bundle.summary;
    }

    case "rekey_get_recovery_request": {
      const address = requireString(args, "address");
      const nonce = requireInteger(args, "nonce");
      return service.getRequest(address, nonce);
    }

    case "rekey_list_guardians": {
      const address = requireString(args, "address");
      const bundle = await service.loadWallet(address);
      return {
        guardians: bundle.summary.policy.guardians,
        threshold: bundle.summary.policy.threshold,
        delaySeconds: bundle.summary.policy.delaySeconds,
        policyVersion: bundle.summary.policy.policyVersion,
      };
    }

    case "rekey_get_activity": {
      const address = requireString(args, "address");
      const limit = args.limit === undefined ? 50 : requireInteger(args, "limit");
      return { events: await service.activity(address, limit) };
    }

    case "rekey_scan_wallet_risk": {
      const address = requireString(args, "address");
      const limit = args.limit === undefined ? 40 : requireInteger(args, "limit");
      if (limit < 1 || limit > 50) {
        throw new RekeyError("invalid_argument", "limit must be between 1 and 50.", 400);
      }
      return await service.scanWalletRisk(address, limit, config);
    }

    case "rekey_get_health": {
      const { rpcReachable, programDeployed } = await service.readiness(config.programId);
      return {
        ok: rpcReachable,
        cluster: config.cluster,
        programId: config.programId,
        rpcReachable,
        programDeployed,
        aiConfigured: config.ai.configured,
        version: "1.0.0",
      };
    }

    case "rekey_get_resilience_score": {
      const address = requireString(args, "address");
      const bundle = await service.loadWallet(address);
      return await service.score(bundle);
    }

    case "rekey_get_rewards": {
      const address = requireString(args, "address");
      const bundle = await service.loadWallet(address);
      return {
        score: await service.score(bundle),
        rewards: await service.rewards(bundle),
        streakDays: 0,
      };
    }

    case "rekey_preflight_action":
    case "rekey_propose_transaction": {
      const address = requireString(args, "address");
      const action = requireString(args, "action");
      const allowed: RecoveryAction[] = [
        "initialize_wallet",
        "update_recovery_policy",
        "initiate",
        "approve",
        "cancel",
        "execute",
        "expire",
        "close_recovery_request",
        "withdraw_sol",
      ];
      if (!allowed.includes(action as RecoveryAction)) {
        throw new RekeyError("unknown_action", `Unknown recovery action: ${action}`, 400);
      }
      const plan = await service.buildPlan(address, action as RecoveryAction, {
        newOwner: optionalAddress(args, "newOwner"),
        nonce: optionalInteger(args, "nonce"),
        actor: optionalAddress(args, "actor"),
        guardians: addressArray(args, "guardians"),
        threshold: optionalInteger(args, "threshold"),
        delaySeconds: optionalInteger(args, "delaySeconds"),
        amount: optionalInteger(args, "amount"),
        recipient: optionalAddress(args, "recipient"),
      });
      return plan;
    }

    case "rekey_get_service_readiness": {
      const { rpcReachable, programDeployed } = await service.readiness(config.programId);
      return {
        ok: rpcReachable && programDeployed,
        cluster: config.cluster,
        programId: config.programId,
        rpcReachable,
        programDeployed,
        aiConfigured: config.ai.configured,
        version: "1.0.0",
      };
    }

    case "rekey_get_network_status": {
      return getNetworkIntel(config);
    }

    case "rekey_get_wallet_health": {
      const address = requireString(args, "address");
      const bundle = await service.loadWallet(address);
      const score = await service.score(bundle);
      const active = bundle.requests.find(
        (r) => r.status === "Pending" || r.status === "Approved",
      );
      return {
        wallet: bundle.summary,
        policy: bundle.summary.policy,
        activeRequest: active ?? null,
        score,
        recommendations: score.factors
          .filter((factor) => factor.impact < 0)
          .map((factor) => factor.detail),
        requestsTruncated: !bundle.requestsComplete,
      };
    }

    default:
      throw new RekeyError("unknown_tool", `Unknown tool: ${name}`, 404);
  }
}

/**
 * Maps a tool failure to the MCP error envelope. Raw provider output, stack
 * traces and headers never reach the agent; failures are logged (redacted).
 */
export function toToolErrorResult(
  toolName: string,
  error: unknown,
  logger: ReturnType<typeof createLogger>,
): { isError: true; content: Array<{ type: string; text: string }> } {
  if (error instanceof RekeyError) {
    incrementCounter("mcp_tool_failures", error.code);
    logger.warn("MCP tool failed", {
      operation: `mcp:${toolName}`,
      errorCode: error.code,
      context: { status: error.status },
    });
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: { code: error.code, message: error.message } }),
        },
      ],
    };
  }
  incrementCounter("mcp_tool_failures", "unexpected_error");
  logger.error("MCP tool crashed", {
    operation: `mcp:${toolName}`,
    errorCode: describeError(error).errorCode,
  });
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code: "unexpected_error",
            message:
              "The tool failed unexpectedly. This is a temporary condition; retrying the same read-only call is safe.",
          },
        }),
      },
    ],
  };
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new RekeyError("invalid_argument", `${key} is required.`, 400);
  }
  if (key === "address") {
    requireValidAddress(value, key);
  }
  return value;
}

function requireValidAddress(value: string, key: string): void {
  try {
    new PublicKey(value);
  } catch {
    throw new RekeyError("invalid_address", `${key} is not a valid Solana address.`, 400);
  }
}

/** Validates an optional base58 address argument, or undefined. */
function optionalAddress(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new RekeyError("invalid_argument", `${key} must be a string.`, 400);
  }
  requireValidAddress(value, key);
  return value;
}

/** Validates an optional integer argument (negative values rejected). */
function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new RekeyError("invalid_argument", `${key} must be an integer.`, 400);
  }
  if (value < 0) {
    throw new RekeyError("invalid_argument", `${key} must be non-negative.`, 400);
  }
  return value;
}

/** Validates an optional array of base58 addresses. */
function addressArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new RekeyError("invalid_argument", `${key} must be an array of addresses.`, 400);
  }
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new RekeyError("invalid_argument", `${key} must contain only strings.`, 400);
    }
    requireValidAddress(entry, key);
  }
  return value as string[];
}

function requireInteger(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new RekeyError("invalid_argument", `${key} must be an integer.`, 400);
  }
  if (key === "nonce" && value < 0) {
    throw new RekeyError("invalid_argument", "nonce must be non-negative.", 400);
  }
  if (key === "limit" && (value < 1 || value > 100)) {
    throw new RekeyError("invalid_argument", "limit must be between 1 and 100.", 400);
  }
  return value;
}

/** Starts the MCP server over stdio. */
export async function startMcp(): Promise<void> {
  const { server } = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint = process.argv[1]?.includes("server/mcp/index");
if (isEntrypoint) {
  startMcp().catch((error) => {
    process.stderr.write(`ReKey MCP Gateway failed: ${String(error)}\n`);
    process.exit(1);
  });
}
