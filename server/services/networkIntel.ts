/**
 * Firecrawl-powered Solana network intelligence.
 *
 * Scrapes the public Solana status page through the Firecrawl API and derives
 * a coarse, clearly-labelled advisory view of current network status. This is
 * THIRD-PARTY content, never protocol state: when Firecrawl is not configured,
 * unreachable, rate-limited or returns unusable content, the result is an
 * explicit `available: false` outcome. Nothing is ever fabricated.
 *
 * The API key is read from environment configuration only and is never
 * logged, echoed, or included in error details.
 */

import type { ServerConfig } from "../config.ts";
import { incrementCounter, observeLatency } from "../observability/metrics.ts";

export type NetworkIntelStatus = "operational" | "degraded";

export interface NetworkIntel {
  available: boolean;
  status: NetworkIntelStatus | null;
  headline: string | null;
  incidents: string[];
  source: string;
  fetchedAt: number | null;
  advisoryOnly: true;
  reason?: "not_configured" | "scrape_failed" | "empty_result";
}

const STATUS_URL = "https://status.solana.com";
const SCRAPE_TIMEOUT_MS = 15_000;
const CACHE_TTL_SECONDS = 300;
const MAX_INCIDENTS = 5;
const MAX_INCIDENT_LENGTH = 160;

const INCIDENT_PATTERN = /incident|degraded|outage|maintenance|investigating|monitoring|identified|partial/i;

let cache: { intel: NetworkIntel; at: number } | null = null;

function unavailable(reason: NonNullable<NetworkIntel["reason"]>): NetworkIntel {
  return {
    available: false,
    status: null,
    headline: null,
    incidents: [],
    source: STATUS_URL,
    fetchedAt: null,
    advisoryOnly: true,
    reason,
  };
}

function deriveIntel(markdown: string): NetworkIntel {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const operational = lines.some((line) => /all systems (are )?operational/i.test(line));
  const incidentLines = lines
    .filter((line) => INCIDENT_PATTERN.test(line) && !/^https?:\/\//.test(line))
    .map((line) => line.replace(/^#+\s*/, "").replace(/[|*_`#]/g, "").trim())
    .filter((line) => line.length >= 4 && line.length <= MAX_INCIDENT_LENGTH);

  const incidents = [...new Set(incidentLines)].slice(0, MAX_INCIDENTS);
  const degraded = !operational || incidents.length > 0;
  const headline = operational && incidents.length === 0
    ? "All Solana systems are reported operational."
    : incidents.length > 0
      ? "The Solana status page reports active or recent incidents."
      : null;

  if (headline === null) return unavailable("empty_result");

  return {
    available: true,
    status: degraded ? "degraded" : "operational",
    headline,
    incidents,
    source: STATUS_URL,
    fetchedAt: Math.floor(Date.now() / 1000),
    advisoryOnly: true,
  };
}

export async function getNetworkIntel(
  config: ServerConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<NetworkIntel> {
  if (!config.firecrawl.configured) return unavailable("not_configured");

  const now = Math.floor(Date.now() / 1000);
  if (cache && now - cache.at < CACHE_TTL_SECONDS) return cache.intel;

  const startedAt = Date.now();
  try {
    const response = await fetchImpl("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.firecrawl.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: STATUS_URL, formats: ["markdown"], onlyMainContent: true }),
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
    });
    observeLatency("firecrawl_scrape", Date.now() - startedAt);
    if (!response.ok) {
      incrementCounter("firecrawl_failures", `http_${response.status}`);
      const intel = unavailable("scrape_failed");
      cache = { intel, at: now };
      return intel;
    }
    const payload = (await response.json()) as { success?: boolean; data?: { markdown?: string } };
    const markdown = payload?.data?.markdown ?? "";
    const intel = markdown.length > 0 ? deriveIntel(markdown) : unavailable("empty_result");
    if (intel.available) {
      cache = { intel, at: now };
    } else {
      incrementCounter("firecrawl_failures", intel.reason ?? "unknown");
    }
    return intel;
  } catch {
    observeLatency("firecrawl_scrape", Date.now() - startedAt);
    incrementCounter("firecrawl_failures", "scrape_failed");
    const intel = unavailable("scrape_failed");
    cache = { intel, at: now };
    return intel;
  }
}

/** Test hook: clears the in-memory cache between scenarios. */
export function resetNetworkIntelCache(): void {
  cache = null;
}
