import React from "react";
import ReactDOM from "react-dom/client";
import { createWallet } from "@passkeys/core";
import { WalletProvider as PasskeysWalletProvider, WalletWidget as PasskeysWalletWidget } from "@passkeys/react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { WalletConnectWalletAdapter } from "@solana/wallet-adapter-walletconnect";
import { WalletAdapterNetwork } from "@solana/wallet-adapter-base";
import { clusterApiUrl } from "@solana/web3.js";
import App from "./App";
import "./styles.css";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./brand.css";

const network = WalletAdapterNetwork.Devnet;
const endpoint = clusterApiUrl(network);
const walletConnectProjectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID?.trim();
const passkeysAppId = import.meta.env.VITE_PASSKEYS_APP_ID?.trim();
const passkeysWallet = createWallet({
  ...(passkeysAppId ? { appId: passkeysAppId } : {}),
  providers: { solana: true },
});
const wallets = [
  new PhantomWalletAdapter(),
  new SolflareWalletAdapter({ network }),
  ...(walletConnectProjectId
    ? [new WalletConnectWalletAdapter({
        network,
        options: {
          relayUrl: "wss://relay.walletconnect.com",
          projectId: walletConnectProjectId,
          metadata: {
            name: "ReKey",
            description: "Non-custodial recovery for Solana wallets",
            url: "https://rekey-final-app.onrender.com",
            icons: ["https://rekey-final-app.onrender.com/rekey-logo.jpg"],
          },
        },
      })]
    : []),
];

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <PasskeysWalletProvider wallet={passkeysWallet}>
    <ConnectionProvider endpoint={endpoint}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <PasskeysWalletWidget />
          <App />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
    </PasskeysWalletProvider>
  </React.StrictMode>
);
