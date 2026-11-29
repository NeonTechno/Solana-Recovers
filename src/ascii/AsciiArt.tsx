import type { CSSProperties } from "react";

/**
 * ReKey ASCII visual system.
 *
 * All artwork in the product is typographic: box-drawing compositions,
 * state timelines, and node graphs rendered in DM Mono. Every component
 * is decorative-by-default (aria-hidden) unless a label is provided,
 * and never conveys information that is not also present as text.
 */

interface AsciiProps {
  className?: string;
  label?: string;
}

function AsciiPre({ art, className = "", label }: { art: string } & AsciiProps) {
  return (
    <pre
      className={`ascii-art ${className}`.trim()}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {art}
    </pre>
  );
}

const HERO_ART = String.raw`
      ┌──────────────── REKEY / RECOVERY STATE MACHINE ────────────────┐
      │                                                               │
      │   OWNER ──▶ REGISTER POLICY ──▶ GUARDIAN CIRCLE  2 / 3        │
      │                                    │                          │
      │                                    ▼                          │
      │   ┌──────────┐   ┌──────────┐   ┌──────────┐   ┌──────────┐    │
      │   │ INITIATED│──▶│ APPROVED │──▶│ TIMELOCK │──▶│ EXECUTED │    │
      │   └──────────┘   └──────────┘   └────┬─────┘   └──────────┘    │
      │        ▲                             │                         │
      │        └────────── CANCELLED ◀───────┘                         │
      │                                                               │
      └───────────────────────────────────────────────────────────────┘
`;

export function AsciiHero({ className = "", label }: AsciiProps) {
  return <AsciiPre art={HERO_ART} className={`ascii-hero ${className}`.trim()} label={label} />;
}

const STATUS_LINES = [
  "$ rekey status --cluster devnet",
  "▸ program ......... awaiting deployment",
  "▸ guardians ....... 0 registered",
  "▸ timelock ........ not configured",
];

export function AsciiStatusStrip({ className = "", label }: AsciiProps) {
  return <AsciiPre art={STATUS_LINES.join("\n")} className={`ascii-status ${className}`.trim()} label={label} />;
}

export interface GuardianNode {
  name: string;
  active?: boolean;
}

/**
 * Owner → guardian approval graph. Data-driven: every guardian becomes a
 * node row; approvers up to the threshold are marked with filled blocks.
 */
export function AsciiGuardianGraph({
  guardians,
  threshold,
  className = "",
  label,
}: {
  guardians: GuardianNode[];
  threshold: number;
  className?: string;
  label?: string;
}) {
  const rows: string[] = [];
  const width = 34;
  rows.push("OWNER ◇".padEnd(width, " ") + "POLICY");
  rows.push("  │".padEnd(width, " ") + `THRESHOLD ${threshold} OF ${guardians.length}`);
  rows.push("  ├─▶ APPROVALS");
  guardians.forEach((guardian, index) => {
    const mark = guardian.active ? "▣" : "◇";
    const connector = index === guardians.length - 1 ? "  └─" : "  ├─";
    rows.push(`${connector} ${mark} ${guardian.name}`.padEnd(width, " ") + (guardian.active ? "APPROVED" : "STANDBY"));
  });
  return <AsciiPre art={rows.join("\n")} className={`ascii-guardians ${className}`.trim()} label={label} />;
}

export interface TimelineStage {
  label: string;
  state: "done" | "active" | "pending";
}

/** Linear recovery lifecycle with position marker. */
export function AsciiTimeline({ stages, className = "", label }: { stages: TimelineStage[] } & AsciiProps) {
  const CELL = 16;
  const top = stages.map(stage => {
    const glyph = stage.state === "done" ? "●" : stage.state === "active" ? "◆" : "○";
    return `${glyph} ${stage.label}`.padEnd(CELL).slice(0, CELL);
  }).join("");
  const railChars: string[] = Array.from({ length: stages.length * CELL }, () => " ");
  stages.forEach((stage, index) => {
    const start = index * CELL;
    if (index > 0) {
      railChars[start - 2] = stage.state === "pending" ? "╶" : "─";
      railChars[start - 1] = stage.state === "pending" ? "╶" : "─";
    }
    if (stage.state === "active") railChars[start] = "▲";
    else if (stage.state === "done") railChars[start] = "┃";
  });
  const art = `${top}\n${railChars.join("")}`;
  return <AsciiPre art={art} className={`ascii-timeline ${className}`.trim()} label={label} />;
}

/** Compact typographic mark used where mascots used to sit. */
export function AsciiMark({ className = "" }: AsciiProps) {
  const art = String.raw`
   ╭───╮
   │ ◇ │
   ╰─┬─╯
  ───┴───▶
`;
  return <AsciiPre art={art} className={`ascii-mark ${className}`.trim()} />;
}

/** Small inline glyphs for navigation cards. */
export function AsciiGlyph({ kind, className = "" }: { kind: "circle" | "flow" | "score" | "signal"; className?: string }) {
  const glyphs = {
    circle: String.raw`◇─◇─◇
  2/3`,
    flow: String.raw`□─▶□─▶□
 timelock`,
    score: String.raw`▰▰▱▱▱
 readiness`,
    signal: String.raw`≡≡≡
 events`,
  } as const;
  return <AsciiPre art={glyphs[kind]} className={`ascii-glyph ${className}`.trim()} />;
}

export function AsciiVaultPattern({ className = "" }: AsciiProps) {
  const art = String.raw`
  ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪
  ▪ ╭─╮ ╭─╮ ╭─╮ ╭─╮ ╭─╮ ▪
  ▪ │◇│ │◇│ │◇│ │◇│ │◇│ ▪   REKEY VAULT LAYOUT
  ▪ ╰─╯ ╰─╯ ╰─╯ ╰─╯ ╰─╯ ▪   PDA-DERIVED · PROGRAM-OWNED
  ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪ ▪
`;
  return <AsciiPre art={art} className={`ascii-pattern ${className}`.trim()} />;
}

export function asciiStepStyle(index: number): CSSProperties {
  return { "--step-index": index } as CSSProperties;
}
