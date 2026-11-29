/**
 * In-process metrics for the ReKey API and MCP gateway.
 *
 * Counters and simple latency aggregates only — no external metrics stack, no
 * new dependencies. Labels are bounded (error codes, tool names, reasons) so
 * the map cannot grow without limit, and no label value ever contains user
 * input beyond a bounded allowlist.
 */

interface CounterSeries {
  [label: string]: number;
}

interface LatencySeries {
  count: number;
  totalMs: number;
  maxMs: number;
}

const counters = new Map<string, CounterSeries>();
const latencies = new Map<string, LatencySeries>();

const MAX_SERIES = 200;

function boundedKey(map: Map<string, unknown>, key: string): string | null {
  if (map.has(key)) return key;
  if (map.size >= MAX_SERIES) return null;
  return key;
}

export function incrementCounter(name: string, label = "none"): void {
  const series = counters.get(name) ?? {};
  const bounded = boundedKey(counters, name) ?? "_overflow";
  const current = counters.get(bounded) ?? series;
  current[label] = (current[label] ?? 0) + 1;
  counters.set(bounded, current);
}

export function observeLatency(operation: string, durationMs: number): void {
  const bounded = boundedKey(latencies, operation) ?? "_overflow";
  const series = latencies.get(bounded) ?? { count: 0, totalMs: 0, maxMs: 0 };
  series.count += 1;
  series.totalMs += durationMs;
  series.maxMs = Math.max(series.maxMs, durationMs);
  latencies.set(bounded, series);
}

export interface MetricsSnapshot {
  counters: Record<string, CounterSeries>;
  latency: Record<string, { count: number; avgMs: number; maxMs: number }>;
}

export function snapshotMetrics(): MetricsSnapshot {
  const latency: MetricsSnapshot["latency"] = {};
  for (const [operation, series] of latencies) {
    latency[operation] = {
      count: series.count,
      avgMs: series.count > 0 ? Math.round(series.totalMs / series.count) : 0,
      maxMs: Math.round(series.maxMs),
    };
  }
  return {
    counters: Object.fromEntries(counters),
    latency,
  };
}

export function resetMetrics(): void {
  counters.clear();
  latencies.clear();
}
