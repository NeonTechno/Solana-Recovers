import type { CSSProperties } from "react";

export type IllustrationName =
  | "wallet"
  | "security"
  | "guardians"
  | "recovery"
  | "assistant"
  | "mcp"
  | "rewards"
  | "resilience"
  | "achievement"
  | "activity";

interface ReKeyIllustrationProps {
  name: IllustrationName;
  className?: string;
  label?: string;
}

const spritePosition: Record<IllustrationName, CSSProperties["backgroundPosition"]> = {
  resilience: "0% 0%",
  guardians: "50% 0%",
  security: "100% 0%",
  recovery: "0% 50%",
  assistant: "50% 50%",
  mcp: "100% 50%",
  achievement: "0% 100%",
  rewards: "50% 100%",
  activity: "100% 100%",
  wallet: "0% 50%",
};

export function ReKeyIllustration({ name, className = "", label }: ReKeyIllustrationProps) {
  return (
    <div
      className={`rk-user-art rk-user-art--${name} ${className}`.trim()}
      style={{ backgroundPosition: spritePosition[name] }}
      data-art={name}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}
