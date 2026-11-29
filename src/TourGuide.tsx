import { useState } from "react";
import { Activity, ArrowRight, Compass, RefreshCw, Users, X } from "lucide-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";

type TourTab = "overview" | "recovery" | "guardians" | "activity";
const steps = [
  { title: "Connect your wallet", detail: "Connect a Solana wallet on Devnet. ReKey never asks for your seed phrase or private key.", tab: "overview" as TourTab, icon: Compass },
  { title: "Choose your guardians", detail: "Learn how trusted people can approve a recovery request. The current guardian list is a demo until registered on-chain.", tab: "guardians" as TourTab, icon: Users },
  { title: "Understand recovery", detail: "Review the request, guardian threshold, cancellation window and timelock before trying the sandbox.", tab: "recovery" as TourTab, icon: RefreshCw },
  { title: "Review wallet activity", detail: "Inspect read-only activity and security signals. Risk flags are advisory, never proof that a wallet is safe.", tab: "activity" as TourTab, icon: Activity },
];
export function TourGuide({ connected, onNavigate, onDismiss }: {
  connected: boolean; onNavigate: (tab: TourTab) => void; onDismiss: () => void;
}) {
  const [index, setIndex] = useState(0);
  const step = steps[index], Icon = step.icon, last = index === steps.length - 1;
  const next = () => {
    if (last) { onDismiss(); return; }
    const nextIndex = index + 1; setIndex(nextIndex); onNavigate(steps[nextIndex].tab);
  };
  return (
    <section className="tour-guide" aria-label="ReKey getting started guide">
      <div className="tour-guide-icon"><Icon size={21} aria-hidden="true" /></div>
      <div className="tour-guide-copy">
        <div className="tour-guide-meta">GETTING STARTED <span>·</span> STEP {index + 1} OF {steps.length}</div>
        <strong>{step.title}</strong><p>{step.detail}</p>
        <div className="tour-guide-progress" aria-hidden="true">{steps.map((item, position) => <span key={item.title} className={position <= index ? "active" : ""} />)}</div>
      </div>
      <div className="tour-guide-actions">
        {index === 0 && !connected ? <WalletMultiButton className="wallet-connect-button" /> :
          <button className="primary-button" type="button" onClick={next}>{last ? "Finish tour" : "Next"} <ArrowRight size={14} aria-hidden="true" /></button>}
        <button className="icon-button" type="button" onClick={onDismiss} aria-label="Close guide"><X size={16}/></button>
      </div>
    </section>
  );
}
