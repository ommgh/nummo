/**
 * What the hosted pages share: tokens, base styles, and the Wallet Standard
 * client. Plain CSS and JS strings, no bundler (see checkout-page.ts).
 */

export const BASE_CSS = /* css */ `
  /* The plum-and-volt system, matching apps/web/src/index.css. Merchant pages
     load no web fonts, so Archivo is used when installed and the system sans otherwise. */
  :root {
    --bg: #f2f0fe; --card: #ffffff; --fg: #232905; --muted: #696d55; --line: #e6e2f6;
    --accent: #550636; --accent-fg: #ffffff; --volt: #e1ff45; --lavender: #a695ff; --mist: #5d95f6;
    --ok: #3f7a14; --warn: #9a6200; --bad: #c4264e; --chip: #f2f0fe; --track: #e9e5ff;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #22010f; --card: #2d0318; --fg: #fbf8ff; --muted: #c6a9bb; --line: rgb(255 255 255 / .11);
      --accent: #e1ff45; --accent-fg: #550636; --ok: #e1ff45; --warn: #ffcf5a; --bad: #ff6f8e; --chip: #3d0724; --track: #3d0724; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 "Archivo Variable", Archivo, ui-sans-serif, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  h1, h2 { letter-spacing: -.035em; font-weight: 500; font-stretch: 112.5%; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 0; padding: 24px; position: relative; }
  .card::before { content: ""; position: absolute; top: -1px; left: -1px; right: -1px; height: 6px;
    background: linear-gradient(90deg, #550636 0 40%, var(--volt) 40% 70%, var(--lavender) 70% 88%, var(--mist) 88%); }
  .muted { color: var(--muted); }
  .merchant, .label { color: var(--muted); font-size: 12px; line-height: 1.35; font-weight: 500; }
  .chip { display: inline-block; background: var(--chip); color: var(--fg); border-radius: 6px; padding: 2px 8px; font-size: 12px; line-height: 1.6; font-weight: 500; }
  .chip.ok { color: var(--ok); } .chip.warn { color: var(--warn); } .chip.bad { color: var(--bad); }
  dl { display: grid; grid-template-columns: 1fr auto; gap: 10px 16px; margin: 16px 0; padding: 14px 0; border-top: 1px dashed var(--line); border-bottom: 1px dashed var(--line); }
  dt { color: var(--muted); } dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; overflow-wrap: anywhere; }
  .note { color: var(--muted); font-size: 13px; margin: 0 0 16px; }
  button, .button { display: inline-flex; align-items: center; gap: 10px; justify-content: center; padding: 10px 18px; border-radius: 10px;
    border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg); font: inherit; font-weight: 500; cursor: pointer; text-decoration: none; transition: opacity .15s, border-color .15s; }
  button:hover, .button:hover { opacity: .9; }
  button.secondary, .button.secondary { background: transparent; color: var(--fg); border-color: var(--line); }
  button.secondary:hover { border-color: var(--fg); opacity: 1; }
  button.danger { background: transparent; color: var(--bad); border-color: var(--line); }
  button.wallet { width: 100%; background: var(--card); color: var(--fg); border-color: var(--line); justify-content: flex-start; padding: 12px 14px; }
  button.wallet:hover { border-color: var(--lavender); opacity: 1; }
  button:disabled { opacity: .55; cursor: progress; }
  button img { width: 22px; height: 22px; border-radius: 6px; }
  input, select { font: inherit; color: var(--fg); background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 9px 12px; }
  input:focus, select:focus { outline: 2px solid var(--lavender); outline-offset: -1px; }
  .status { margin-top: 12px; min-height: 1.5em; overflow-wrap: anywhere; }
  .status.bad { color: var(--bad); } .status.ok { color: var(--ok); }
  a { color: var(--accent); }
  .foot { color: var(--muted); font-size: 12px; line-height: 1.4; text-align: center; margin-top: 16px; }
  .mono { font-family: "Geist Mono Variable", ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
`;

/**
 * Wallet Standard discovery and helpers, as a script fragment. Defines
 * `nummoWallets` with:
 *   list()                      usable wallets (connect + solana:signTransaction)
 *   onChange(fn)                called when a wallet registers
 *   connect(wallet)             -> account
 *   sign(wallet, account, b64, network) -> signed transaction, base64
 * Every current Solana wallet (Phantom, Solflare, Backpack) implements the
 * two window events used here.
 */
export const WALLET_JS = /* js */ `
const nummoWallets = (() => {
  const wallets = [];
  const listeners = [];
  const registry = { register: (...ws) => { for (const w of ws) if (!wallets.includes(w)) wallets.push(w); listeners.forEach((f) => f()); return () => {}; } };
  window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(registry); } catch {} });
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry }));
  const b64ToBytes = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const bytesToB64 = (u) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
  const usable = (w) => w.features["standard:connect"] && w.features["solana:signTransaction"];
  return {
    list: () => wallets.filter(usable),
    onChange: (f) => listeners.push(f),
    async connect(w) {
      const { accounts } = await w.features["standard:connect"].connect();
      const account = (accounts && accounts[0]) || w.accounts[0];
      if (!account) throw new Error("The wallet did not share an account.");
      return account;
    },
    async sign(w, account, transaction, network) {
      const chain = network === "mainnet" ? "solana:mainnet" : "solana:devnet";
      const [out] = await w.features["solana:signTransaction"].signTransaction({ account, transaction: b64ToBytes(transaction), chain });
      return bytesToB64(out.signedTransaction);
    },
    /** Buttons for each wallet, calling onPick(wallet). */
    buttons(box, label, onPick) {
      box.innerHTML = "";
      const list = this.list();
      if (list.length === 0) {
        box.innerHTML = '<p class="note">No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload.</p>';
        return;
      }
      for (const w of list) {
        const b = document.createElement("button");
        b.className = "wallet";
        if (w.icon) { const img = document.createElement("img"); img.src = w.icon; img.alt = ""; b.append(img); }
        b.append(document.createTextNode(label + " " + w.name));
        b.onclick = () => onPick(w);
        box.append(b);
      }
    },
  };
})();
const explorerTx = (sig, network) => "https://explorer.solana.com/tx/" + sig + (network === "mainnet" ? "" : "?cluster=" + network);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => a && a.length > 12 ? a.slice(0, 4) + "…" + a.slice(-4) : a;
const fmtDate = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
`;
