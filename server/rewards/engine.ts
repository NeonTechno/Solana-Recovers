/**
 * Deterministic resilience score + Lifeline Rewards engine.
 *
 * The score is computed purely from on-chain policy state so it is reproducible
 * offline and never depends on the AI provider. The AI may *explain* the score,
 * but it may not produce it.
 */

import type { LifelineReward, ResilienceScore, WalletPolicy } from "../../shared/types.ts";

export interface ScoreInput {
  policy: WalletPolicy;
  /** true when the wallet currently has a Pending or Approved recovery request */
  hasActiveRequest: boolean;
  /**
   * V-rewards: true when the vault holds SOL BEYOND its rent-exempt minimum.
   * A freshly initialized vault is rent-funded by the program and must not
   * count as user funding.
   */
  vaultFundedBeyondRent: boolean;
  /**
   * @deprecated V-rewards: no on-chain account exposes a policy update
   * timestamp, so this field is UNUSED. Kept for call-site compatibility.
   * Use policy.policyVersion instead, which IS on-chain data.
   */
  policyUpdatedAt: number;
  /** current unix seconds */
  now: number;
}

export interface ScoreFactor {
  id: string;
  label: string;
  impact: number;
  detail: string;
}

const DAY = 24 * 60 * 60;

export function computeResilienceScore(input: ScoreInput): ResilienceScore {
  const { policy, hasActiveRequest, vaultFundedBeyondRent, policyUpdatedAt, now } = input;
  const factors: ScoreFactor[] = [];

  // --- Guardian breadth & fault tolerance ---------------------------------
  const guardianCount = policy.guardians.length;
  if (guardianCount === 0) {
    factors.push({
      id: "guardians",
      label: "No guardians configured",
      impact: -1,
      detail: "Without a guardian, nobody can help recover this wallet.",
    });
  } else {
    // V-rewards fault tolerance: the set survives losing
    // (guardianCount - threshold) guardians. The old classification awarded a
    // full +1 to any 4+ guardian set even when the threshold made the set
    // unusable after a single key loss.
    const toleratedLosses = guardianCount - policy.threshold;
    if (toleratedLosses <= 0) {
      factors.push({
        id: "guardians",
        label: `Threshold too strict (${policy.threshold} of ${guardianCount})`,
        impact: -0.6,
        detail:
          "The threshold is at or above the guardian count: losing a single guardian key can make recovery permanently impossible.",
      });
    } else if (guardianCount === 1) {
      factors.push({
        id: "guardians",
        label: "Single guardian",
        impact: -0.6,
        detail: "One guardian is a single point of failure. Add more trusted guardians.",
      });
    } else if (guardianCount >= 4) {
      factors.push({
        id: "guardians",
        label: `${guardianCount} guardians (${toleratedLosses} tolerated key losses)`,
        impact: 1,
        detail: "A broad guardian set survives the loss of any single guardian.",
      });
    } else {
      factors.push({
        id: "guardians",
        label: `${guardianCount} guardians (${toleratedLosses} tolerated key loss)`,
        impact: 0.5,
        detail: "A workable guardian set. More guardians means more resilience.",
      });
    }
  }

  // --- Threshold ratio --------------------------------------------------
  const threshold = policy.threshold;
  if (guardianCount > 0) {
    const ratio = threshold / guardianCount;
    if (ratio <= 0.34) {
      factors.push({
        id: "threshold",
        label: `Low threshold (${threshold} of ${guardianCount})`,
        impact: -0.4,
        detail:
          "A single guardian can complete a recovery. Consider requiring more approvals.",
      });
    } else if (ratio >= 0.67) {
      factors.push({
        id: "threshold",
        label: `Strong threshold (${threshold} of ${guardianCount})`,
        impact: 1,
        detail: "Multiple guardians must agree before the owner can change.",
      });
    } else {
      factors.push({
        id: "threshold",
        label: `Balanced threshold (${threshold} of ${guardianCount})`,
        impact: 0.5,
        detail: "A sensible balance between security and recoverability.",
      });
    }
  }

  // --- Timelock ---------------------------------------------------------
  const delayDays = policy.delaySeconds / DAY;
  if (policy.delaySeconds < DAY) {
    factors.push({
      id: "timelock",
      label: "Short timelock",
      impact: -0.5,
      detail:
        "A recovery can execute quickly. A longer delay gives you time to cancel a malicious request.",
    });
  } else if (delayDays >= 7) {
    factors.push({
      id: "timelock",
      label: `${Math.round(delayDays)}-day timelock`,
      impact: 1,
      detail: "A long timelock gives you ample time to react to an unwanted request.",
    });
  } else if (delayDays >= 2) {
    factors.push({
      id: "timelock",
      label: `${Math.round(delayDays)}-day timelock`,
      impact: 0.5,
      detail: "A reasonable window to notice and cancel an unwanted recovery.",
    });
  } else {
    factors.push({
      id: "timelock",
      label: "One-day timelock",
      impact: 0.2,
      detail: "A one-day window to react. Longer is safer.",
    });
  }

  // --- Active recovery request -----------------------------------------
  if (hasActiveRequest) {
    factors.push({
      id: "active_request",
      label: "Recovery request in progress",
      impact: -0.3,
      detail:
        "A recovery request is live. Review it carefully and cancel it if you did not expect it.",
    });
  } else {
    factors.push({
      id: "active_request",
      label: "No active recovery request",
      impact: 0.3,
      detail: "Nothing is currently trying to change the owner of this wallet.",
    });
  }

  // --- Policy freshness ---------------------------------------------------
  // V-rewards: the previous implementation took a policyUpdatedAt timestamp
  // that no on-chain account provides, so this factor was dead code
  // (hardcoded 0). policyVersion IS verifiable on-chain data: any version
  // above 1 proves the guardian policy was reviewed after initialization.
  if (policy.policyVersion > 1) {
    factors.push({
      id: "policy_freshness",
      label: `Policy reviewed (version ${policy.policyVersion})`,
      impact: 0.2,
      detail: "The guardian policy has been updated since the wallet was created.",
    });
  } else {
    factors.push({
      id: "policy_freshness",
      label: "Policy never reviewed",
      impact: -0.2,
      detail:
        "The guardian policy is still the original one. Review your guardians and timelock.",
    });
  }

  // --- Funding ----------------------------------------------------------
  if (vaultFundedBeyondRent) {
    factors.push({
      id: "funding",
      label: "Vault funded beyond rent",
      impact: 0.1,
      detail: "The vault holds SOL beyond its rent floor, so the recovery path is funded.",
    });
  } else {
    factors.push({
      id: "funding",
      label: "Vault never funded",
      impact: -0.1,
      detail: "Move a small amount of SOL into the vault so the path is verifiable.",
    });
  }

  const raw = factors.reduce((sum, factor) => sum + factor.impact, 0);
  // V-rewards: dividing by the factor COUNT made the top bands unreachable —
  // the best possible raw impact (+3.6) normalized by 6 factors tops out at
  // 80, so no wallet could ever reach the "resilient" band. Normalize against
  // the theoretical best (+3.6) and worst (-2.5) raw sums instead, so every
  // band is reachable and 100 is attainable by a genuinely strong wallet.
  const MAX_RAW = 3.6;
  const MIN_RAW_ABS = 2.5;
  const normalized = raw >= 0 ? raw / MAX_RAW : raw / MIN_RAW_ABS; // -1 .. 1
  const score = Math.max(0, Math.min(100, Math.round(50 + normalized * 50)));

  return {
    score,
    band: bandFor(score),
    factors,
    computedAt: input.now,
  };
}

export function bandFor(score: number): ResilienceScore["band"] {
  if (score >= 85) return "resilient";
  if (score >= 70) return "strong";
  if (score >= 50) return "fair";
  if (score >= 30) return "weak";
  return "critical";
}

export function computeLifelineRewards(
  input: ScoreInput,
  streakDays = 0,
): LifelineReward[] {
  const { policy, hasActiveRequest, vaultFundedBeyondRent } = input;
  const guardianCount = policy.guardians.length;
  const threshold = policy.threshold;

  const rewards: LifelineReward[] = [
    {
      id: "first-guardian",
      title: "First Guardian",
      description: "Add your first guardian so someone can help you recover access.",
      requirement: "Configure at least one guardian.",
      progress: guardianCount >= 1 ? 100 : 0,
      earned: guardianCount >= 1,
      points: 100,
    },
    {
      id: "guardian-circle",
      title: "Guardian Circle",
      description: "Build a guardian set that survives losing any single guardian.",
      requirement: "Configure three or more guardians.",
      progress: Math.min(100, Math.round((guardianCount / 3) * 100)),
      earned: guardianCount >= 3,
      points: 250,
    },
    {
      id: "two-of-three",
      title: "Two-Thirds Protection",
      description: "Require most of your guardians to agree before the owner changes.",
      requirement: "Set a threshold of two-thirds or more of your guardians.",
      progress:
        guardianCount === 0
          ? 0
          : Math.min(100, Math.round((threshold / guardianCount) * 150)),
      earned:
        guardianCount >= 3 && threshold / guardianCount >= 2 / 3,
      points: 300,
    },
    {
      id: "cooling-off",
      title: "Cooling-Off Period",
      description: "Give yourself time to cancel an unwanted recovery request.",
      requirement: "Set a recovery delay of seven days or more.",
      progress: Math.min(100, Math.round((policy.delaySeconds / (7 * DAY)) * 100)),
      earned: policy.delaySeconds >= 7 * DAY,
      points: 200,
    },
    {
      id: "funded-vault",
      title: "Proof of Life",
      description: "Fund the vault so you can verify the recovery path end to end.",
      requirement: "Hold SOL in the ReKey vault beyond its rent-exempt minimum.",
      progress: vaultFundedBeyondRent ? 100 : 0,
      earned: vaultFundedBeyondRent,
      points: 150,
    },
    {
      id: "clear-signals",
      title: "Clear Signals",
      description: "Keep your recovery queue clean so a real request is easy to spot.",
      requirement: "Have no active recovery request.",
      progress: hasActiveRequest ? 0 : 100,
      earned: !hasActiveRequest,
      points: 100,
    },
    // V-rewards: the "Steady Hand" streak reward was REMOVED. Visit streaks
    // are not tracked by any on-chain or server data source; the previous
    // implementation compared against a hardcoded 0, an unsupported claim.
    // It returns only when a verifiable event ledger exists (see
    // docs/vibe-reliability-report.md for that design).
  ];

  return rewards;
}
