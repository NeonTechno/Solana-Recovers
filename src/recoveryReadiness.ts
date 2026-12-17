export type ReadinessLoadState = "loading" | "configured" | "not_configured" | "unavailable";
export type ReadinessStepStatus = "complete" | "incomplete" | "loading" | "unavailable";

export interface ReadinessPolicy {
  guardians: Array<{ address: string }>;
  threshold: number;
  delaySeconds: number;
}

export interface ReadinessStep {
  id: "wallet" | "policy" | "guardians" | "delay";
  label: string;
  status: ReadinessStepStatus;
}

export interface RecoveryReadiness {
  checks: ReadinessStep[];
  completed: number;
  percent: number;
  headline: string;
  description: string;
}

/**
 * Builds a transparent setup-completeness indicator from wallet connection and
 * API-reported on-chain policy state. This is not a security score or audit.
 */
export function buildRecoveryReadiness(
  connected: boolean,
  policy: ReadinessPolicy | null,
  loadState: ReadinessLoadState,
): RecoveryReadiness {
  const policyStatus: ReadinessStepStatus = loadState === "loading"
    ? "loading"
    : loadState === "unavailable"
      ? "unavailable"
      : policy
        ? "complete"
        : "incomplete";
  const guardiansValid = Boolean(
    policy && policy.guardians.length > 0 && Number.isInteger(policy.threshold)
      && policy.threshold >= 1 && policy.threshold <= policy.guardians.length,
  );
  const delayValid = Boolean(policy && Number.isFinite(policy.delaySeconds) && policy.delaySeconds > 0);
  const checks: ReadinessStep[] = [
    { id: "wallet", label: "Connect a Solana wallet", status: connected ? "complete" : "incomplete" },
    { id: "policy", label: "Register a ReKey wallet policy", status: policyStatus },
    { id: "guardians", label: "Set guardians and a valid approval threshold", status: loadState === "loading" ? "loading" : loadState === "unavailable" ? "unavailable" : guardiansValid ? "complete" : "incomplete" },
    { id: "delay", label: "Configure a recovery delay", status: loadState === "loading" ? "loading" : loadState === "unavailable" ? "unavailable" : delayValid ? "complete" : "incomplete" },
  ];
  const completed = checks.filter(step => step.status === "complete").length;
  const percent = Math.round((completed / checks.length) * 100);
  const unavailable = checks.some(step => step.status === "unavailable" || step.status === "loading");
  const headline = loadState === "loading"
    ? "Checking your recovery setup"
    : loadState === "unavailable"
      ? "Recovery policy could not be verified"
      : !connected
        ? "Connect your wallet to get started"
        : loadState === "not_configured"
          ? "No ReKey policy found for this wallet"
          : completed === checks.length
            ? "Your recovery setup is configured"
            : "Your recovery setup needs attention";
  const description = loadState === "loading"
    ? "Checking the ReKey API for an on-chain policy. The indicator updates when the check finishes."
    : loadState === "unavailable"
      ? "The API could not verify the policy. This is unknown status, not proof that the wallet is unprotected."
      : loadState === "not_configured"
        ? "A connected wallet is not automatically a ReKey smart wallet. Initialize a ReKey policy to enable guardian recovery."
        : completed === checks.length
          ? "The API reports a policy with a valid guardian threshold and a configured delay. Always verify transactions in your wallet."
          : "This is a setup-completeness indicator based on available wallet and policy data, not a security rating or guarantee.";
  return { checks, completed, percent, headline, description };
}
