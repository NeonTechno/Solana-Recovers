/**
 * Read-only wallet activity risk scanner.
 * Solana RPC supplies transaction history. Firecrawl only enriches unfamiliar
 * program IDs with external web references; those results are untrusted.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import type { ServerConfig } from "../config.ts";
import { incrementCounter, observeLatency } from "../observability/metrics.ts";

export type RiskSeverity = "high" | "medium" | "low";
export interface WalletRiskFinding {
  id: string;
  severity: RiskSeverity;
  category: "token_authority" | "account_closure" | "possible_spam_token" | "unrecognized_program" | "web_report" | "failed_transaction";
  title: string;
  detail: string;
  signature?: string;
  mint?: string;
  programId?: string;
  sourceUrl?: string;
}
export interface WalletRiskReport {
  address: string;
  scannedAt: number;
  scannedTransactions: number;
  signaturesChecked: number;
  unparsedTransactions: number;
  complete: boolean;
  riskLevel: "high" | "medium" | "low" | "no_obvious_signals";
  findings: WalletRiskFinding[];
  unknownPrograms: string[];
  externalIntel: {
    available: boolean;
    reason?: "not_configured" | "search_failed" | "no_unrecognized_programs" | "rate_limited";
    reports: Array<{ title: string; url: string; description: string; programIds: string[] }>;
    advisoryOnly: true;
  };
  note: string;
}

const CACHE_TTL_SECONDS = 180;
const FIRECRAWL_TIMEOUT_MS = 12_000;
const MAX_SCAN_LIMIT = 50;
const MAX_UNKNOWN_PROGRAMS = 5;
const MAX_FINDINGS = 30;
const ALLOWED_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Stake11111111111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "AddressLookupTab1e1111111111111111111111111",
  "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS",
]);
const cache = new Map<string, { at: number; report: WalletRiskReport }>();
let firecrawlWindowStartedAt = Date.now();
let firecrawlSearchCount = 0;
const FIRECRAWL_SEARCHES_PER_MINUTE = 12;

function amount(value: unknown): bigint {
  try { return BigInt(typeof value === "string" ? value : "0"); } catch { return 0n; }
}
function parsedInstruction(instruction: unknown): { programId: string; type: string; info: Record<string, unknown> } | null {
  if (!instruction || typeof instruction !== "object") return null;
  const item = instruction as { programId?: unknown; parsed?: unknown };
  // web3.js parsed and partially-decoded instructions expose programId as a
  // base58 string. Accept PublicKey too for adapter/test callers, but never
  // silently drop the normal RPC representation.
  let programId: string;
  try {
    if (typeof item.programId === "string") {
      programId = new PublicKey(item.programId).toBase58();
    } else if (item.programId instanceof PublicKey) {
      programId = item.programId.toBase58();
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (!item.parsed || typeof item.parsed !== "object") return { programId, type: "", info: {} };
  const parsed = item.parsed as { type?: unknown; info?: unknown };
  const info = parsed.info && typeof parsed.info === "object" ? parsed.info as Record<string, unknown> : {};
  return { programId, type: typeof parsed.type === "string" ? parsed.type.toLowerCase() : "", info };
}
function hasWalletAuthority(info: Record<string, unknown>, address: string): boolean {
  return [info.authority, info.owner, info.multisigAuthority].some(value => value === address);
}
function unavailableIntel(reason: NonNullable<WalletRiskReport["externalIntel"]["reason"]>) {
  return { available: false, reason, reports: [] as WalletRiskReport["externalIntel"]["reports"], advisoryOnly: true as const };
}

async function enrichWithFirecrawl(
  programIds: string[],
  config: ServerConfig,
  fetchImpl: typeof fetch,
): Promise<WalletRiskReport["externalIntel"]> {
  if (programIds.length === 0) return unavailableIntel("no_unrecognized_programs");
  if (!config.firecrawl.configured) return unavailableIntel("not_configured");
  const now = Date.now();
  if (now - firecrawlWindowStartedAt >= 60_000) {
    firecrawlWindowStartedAt = now;
    firecrawlSearchCount = 0;
  }
  if (firecrawlSearchCount >= FIRECRAWL_SEARCHES_PER_MINUTE) return unavailableIntel("rate_limited");
  firecrawlSearchCount += 1;
  const startedAt = Date.now();
  try {
    const response = await fetchImpl("https://api.firecrawl.dev/v2/search", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.firecrawl.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: "Solana program IDs " + programIds.join(" ") + " scam phishing malicious reports",
        limit: 5,
        sources: ["web"],
      }),
      signal: AbortSignal.timeout(FIRECRAWL_TIMEOUT_MS),
    });
    observeLatency("firecrawl_wallet_risk_search", Date.now() - startedAt);
    if (!response.ok) {
      incrementCounter("firecrawl_failures", "wallet_risk_http_" + response.status);
      return unavailableIntel("search_failed");
    }
    const payload = await response.json() as {
      success?: boolean;
      data?: { web?: Array<{ title?: string; url?: string; description?: string }> };
    };
    if (payload.success === false) return unavailableIntel("search_failed");
    const reports = (payload.data?.web ?? []).flatMap(item => {
      const title = typeof item.title === "string" ? item.title.slice(0, 180) : "";
      const description = typeof item.description === "string" ? item.description.slice(0, 260) : "";
      let url = "";
      try {
        const parsed = new URL(item.url ?? "");
        if (parsed.protocol === "https:") url = parsed.toString();
      } catch { return []; }
      const haystack = title + " " + description + " " + url;
      const matches = programIds.filter(id => haystack.includes(id));
      if (!matches.length || !url) return [];
      return [{ title: title || "External program reference", url, description, programIds: matches }];
    }).slice(0, 5);
    return { available: true, reports, advisoryOnly: true };
  } catch {
    observeLatency("firecrawl_wallet_risk_search", Date.now() - startedAt);
    incrementCounter("firecrawl_failures", "wallet_risk_search_failed");
    return unavailableIntel("search_failed");
  }
}

export async function scanWalletHistory(
  connection: Connection,
  owner: PublicKey,
  limit = 40,
  config: ServerConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<WalletRiskReport> {
  const boundedLimit = Math.min(Math.max(Math.floor(limit) || 1, 1), MAX_SCAN_LIMIT);
  const address = owner.toBase58();
  const cacheKey = address + ":" + boundedLimit;
  const now = Math.floor(Date.now() / 1000);
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < CACHE_TTL_SECONDS) return cached.report;

  const signatures = await connection.getSignaturesForAddress(owner, { limit: boundedLimit }, "confirmed");
  const signatureList = signatures.map(entry => entry.signature);
  const transactions = signatureList.length
    ? await connection.getParsedTransactions(signatureList, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
    : [];

  const findings: WalletRiskFinding[] = [];
  const unknownPrograms = new Set<string>();
  const addFinding = (finding: WalletRiskFinding) => {
    if (findings.length < MAX_FINDINGS && !findings.some(existing => existing.id === finding.id)) findings.push(finding);
  };

  for (let index = 0; index < transactions.length; index += 1) {
    const transaction = transactions[index];
    if (!transaction?.meta) continue;
    const signature = signatureList[index];
    if (transaction.meta.err) {
      addFinding({
        id: "failed:" + signature, severity: "low", category: "failed_transaction",
        title: "Failed transaction", detail: "This transaction failed on-chain. A failure alone does not indicate a scam.",
        signature,
      });
    }

    const messageInstructions = transaction.transaction.message.instructions ?? [];
    const innerInstructions = (transaction.meta.innerInstructions ?? []).flatMap(group => group.instructions);
    for (const rawInstruction of [...messageInstructions, ...innerInstructions]) {
      const instruction = parsedInstruction(rawInstruction);
      if (!instruction) continue;
      const programId = instruction.programId;
      const type = instruction.type;
      const info = instruction.info;
      if (!ALLOWED_PROGRAMS.has(programId)) unknownPrograms.add(programId);

      if (["approve", "approvechecked", "setauthority"].includes(type) && hasWalletAuthority(info, address)) {
        addFinding({
          id: "authority:" + signature + ":" + type, severity: "high", category: "token_authority",
          title: type === "setauthority" ? "Token authority changed" : "Token delegate approval detected",
          detail: "This transaction changed a token authority or granted a delegate permission. Confirm that you intended this exact approval.",
          signature, programId,
        });
      } else if (type === "closeaccount" && hasWalletAuthority(info, address)) {
        addFinding({
          id: "close:" + signature, severity: "medium", category: "account_closure",
          title: "Token account closure detected",
          detail: "A token account closure appears in this transaction. Verify the destination of its rent and that the closure was expected.",
          signature, programId,
        });
      }
    }

    const before = new Map<string, bigint>();
    for (const token of transaction.meta.preTokenBalances ?? []) {
      if (token.owner === address) before.set(token.mint, amount(token.uiTokenAmount?.amount));
    }
    for (const token of transaction.meta.postTokenBalances ?? []) {
      if (token.owner !== address) continue;
      const after = amount(token.uiTokenAmount?.amount);
      const prior = before.get(token.mint) ?? 0n;
      if (after > prior && prior === 0n) {
        addFinding({
          id: "token-in:" + signature + ":" + token.mint, severity: "low", category: "possible_spam_token",
          title: "New token balance appeared",
          detail: "A new token balance appeared in this wallet. It may be legitimate, but unsolicited airdrop tokens can be used to lure users to malicious sites.",
          signature, mint: token.mint,
        });
      }
    }
  }

  const programIds = [...unknownPrograms].slice(0, MAX_UNKNOWN_PROGRAMS);
  const externalIntel = await enrichWithFirecrawl(programIds, config, fetchImpl);
  for (const report of externalIntel.reports) {
    for (const programId of report.programIds) {
      addFinding({
        id: "web:" + programId + ":" + report.url, severity: "medium", category: "web_report",
        title: "External web result mentions this program",
        detail: "An unverified web search result mentions program " + programId + ". Open the source and assess its credibility; this is not a confirmed scam label.",
        programId, sourceUrl: report.url,
      });
    }
  }
  for (const programId of programIds) {
    if (findings.length >= MAX_FINDINGS) break;
    addFinding({
      id: "program:" + programId, severity: "low", category: "unrecognized_program",
      title: "Unrecognized program interaction",
      detail: "This program is not in ReKey's small common-program allowlist. Unknown does not mean malicious; verify the program before signing.",
      programId,
    });
  }

  const scannedTransactions = transactions.filter(transaction => Boolean(transaction?.meta)).length;
  const unparsedTransactions = Math.max(0, signatureList.length - scannedTransactions);
  const complete = unparsedTransactions === 0;
  const riskLevel = findings.some(item => item.severity === "high") ? "high"
    : findings.some(item => item.severity === "medium") ? "medium"
      : findings.length ? "low" : "no_obvious_signals";
  const report: WalletRiskReport = {
    address,
    scannedAt: now,
    scannedTransactions,
    signaturesChecked: signatureList.length,
    unparsedTransactions,
    complete,
    riskLevel,
    findings,
    unknownPrograms: programIds,
    externalIntel,
    note: "Heuristic scan only. No finding proves a wallet is compromised, and no findings do not prove it is safe. A partial scan is not conclusive. ReKey does not sign or submit transactions during this scan.",
  };
  cache.set(cacheKey, { at: now, report });
  if (cache.size > 100) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  return report;
}

export function resetWalletRiskCache(): void { cache.clear(); firecrawlWindowStartedAt = Date.now(); firecrawlSearchCount = 0; }
