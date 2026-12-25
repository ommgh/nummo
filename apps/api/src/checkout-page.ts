/**
 * The hosted checkout page (doc 03, "Activation: one signature", "Plan changes",
 * "One-off purchases"). Plain HTML and JS, no bundler: wallets are discovered
 * with the Wallet Standard's two window events, which every current Solana
 * wallet (Phantom, Solflare, Backpack) implements. The page never broadcasts:
 * the wallet signs, the server checks, co-signs and sends.
 */

import { BASE_CSS, WALLET_JS } from "./page-kit.ts";

export const CHECKOUT_PAGE = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Checkout</title>
<style>
${BASE_CSS}
  main { max-width: 440px; margin: 0 auto; padding: 32px 16px 48px; }
  [hidden] { display: none !important; }
  h1 { font-size: 28px; margin: 8px 0 16px; }
  .wallets { display: grid; gap: 8px; }
  .lead { font-weight: 600; margin: 0 0 12px; }
  #code { display: flex; gap: 8px; margin: 0 0 16px; }
  #code input { flex: 1; min-width: 0; text-transform: uppercase; }
  #code input::placeholder { text-transform: none; }
</style>
</head>
<body>
<main>
  <div class="card">
    <div class="merchant" id="merchant">&nbsp;</div>
    <h1 id="title">Loading…</h1>
    <span class="chip" id="network" hidden></span>
    <p class="lead" id="lead" hidden></p>
    <dl id="terms" hidden></dl>
    <form id="code" hidden>
      <input id="code-input" name="code" autocomplete="off" maxlength="60" placeholder="Discount code" aria-label="Discount code">
      <button class="secondary" type="submit">Apply</button>
    </form>
    <p class="note" id="explain" hidden></p>
    <div class="wallets" id="wallets"></div>
    <div class="status" id="status" role="status" aria-live="polite"></div>
  </div>
  <p class="foot">Payments settle in USDC on Solana. Powered by nummo.</p>
</main>
<script>
${WALLET_JS}
(() => {
  const id = location.pathname.split("/").filter(Boolean).pop();
  const $ = (x) => document.getElementById(x);
  const status = (text, cls = "") => { const s = $("status"); s.textContent = text; s.className = "status " + cls; };
  let session = null;
  let busy = false;

  async function api(path, body) {
    const r = await fetch("/checkout/" + id + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error((j.error && j.error.message) || ("HTTP " + r.status)), { code: j.error && j.error.code });
    return j;
  }

  function terms(rows) {
    const dl = $("terms");
    dl.hidden = false;
    dl.innerHTML = rows.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("");
  }

  function render() {
    const box = $("wallets");
    if (!session) return;
    box.innerHTML = "";
    if (session.status === "completed") return;
    if (session.status === "expired") { status("This checkout link has expired. Ask the merchant for a new one.", "bad"); return; }
    if (session.kind !== "topup" && !session.onchain) { status("This plan is not available on-chain.", "bad"); return; }
    const verb = session.kind === "change" ? "Switch with" : session.trial ? "Start the trial with" : session.autopay ? "Approve with" : "Pay with";
    nummoWallets.buttons(box, verb, pay);
    if (session.requiredWallet) {
      const p = document.createElement("p");
      p.className = "note";
      p.innerHTML = "Use the wallet that pays for your current plan: <span class=mono>" + esc(short(session.requiredWallet)) + "</span>";
      box.prepend(p);
    }
  }
  nummoWallets.onChange(render);

  const perPeriod = (s) => s.onchain.period.replace("every ", "per ");
  const lasts = (d) => d.periods === "forever" ? "" : d.periods === 1 ? ", first period only" : ", first " + d.periods + " periods";

  function planTerms(s) {
    const rows = [];
    let lead = "";
    if (s.kind === "change") {
      rows.push(["From", s.change.from.name]);
      if (Number(s.change.credit) > 0) rows.push(["Credit for unused time", "−" + s.change.credit + " USDC"]);
    }
    if (s.autopay) {
      lead = "Nothing is charged now.";
      rows.push(["Due now", "0 USDC"]);
      rows.push([s.merchant + " can charge you at most", s.onchain.ceiling + " USDC " + perPeriod(s)]);
      rows.push(["The limit starts again", s.onchain.period]);
      return { rows, lead, explain: "You sign once. After that " + s.merchant + " charges your wallet for what you owe as it comes up, without asking again, and never more than " + s.onchain.ceiling + " USDC " + perPeriod(s) +
        " in total. The Solana Subscriptions program enforces that limit. You pay no network fees and need no SOL. Cancel any time from your wallet." };
    }
    if (s.discount) rows.push(["Price", s.base + " USDC " + s.onchain.period]);
    if (s.discount) rows.push(["Discount " + s.discount.code, "−" + s.discount.amount + " USDC" + lasts(s.discount)]);
    if (s.trial) {
      lead = "Nothing is charged now.";
      rows.push(["Due now", "0 USDC"]);
      rows.push(["First charge", s.trial.firstCharge + " USDC on " + fmtDate(s.trial.endsAt)]);
      if (!s.discount) rows.push(["Price after that", s.base + " USDC " + s.onchain.period]);
    } else {
      rows.push(["Due now", s.firstCharge + " USDC"]);
    }
    rows.push(["Most you can be charged", s.onchain.ceiling + " USDC " + perPeriod(s)]);
    rows.push(["Billing period", s.onchain.period + ", starting now"]);
    const start = s.trial
      ? "You sign once, now. The first charge covers what is left of the first period after your trial. Cancel before " + fmtDate(s.trial.endsAt) + " and you pay nothing. After that the merchant can collect up to the amount above each period, "
      : (s.kind === "change" ? "You sign once: the new subscription starts now and your current one is cancelled; it can still collect usage you already had this period. " : "You sign once. ") +
        "The merchant can then collect up to the amount above each period, ";
    return { rows, lead, explain: start + "and never more: the Solana Subscriptions program enforces it. You pay no network fees and need no SOL. Cancel any time from your wallet." };
  }

  function show(s) {
    session = s;
    $("lead").hidden = true;
    $("code").hidden = !s.acceptsDiscount;
    $("merchant").textContent = s.merchant;
    const n = $("network"); n.hidden = false; n.textContent = s.network === "mainnet" ? "Solana" : "Solana " + s.network;
    const explain = $("explain");
    if (s.kind === "topup") {
      const name = (s.topup.feature && (s.topup.feature.name || s.topup.feature.id)) || "balance";
      $("title").textContent = "Buy " + Number(s.topup.quantity).toLocaleString() + " " + name;
      terms([["Price", s.firstCharge + " USDC"], ["Paid to", short(s.topup.payTo)]]);
      explain.hidden = false;
      explain.textContent = "A one-off payment: your wallet sends the amount above to the merchant, once. You pay no network fees and need no SOL.";
    } else if (s.plan) {
      $("title").textContent = s.kind === "change" ? "Switch to " + s.plan.name : s.plan.name;
      if (s.onchain) {
        const t = planTerms(s);
        terms(t.rows);
        $("lead").hidden = !t.lead;
        $("lead").textContent = t.lead;
        explain.hidden = false;
        explain.textContent = t.explain;
      }
    }
    if (s.status === "completed") {
      $("status").innerHTML = (s.kind === "topup" ? "Paid. " : s.kind === "change" ? "Switched. " : s.trial ? "Your trial has started. Nothing was charged. " : s.autopay ? "Approved. Nothing was charged. " : "Subscribed. ") +
        '<a href="' + explorerTx(s.signature, s.network) + '" target="_blank" rel="noopener">View the transaction</a>';
      $("status").className = "status ok";
      if (s.successUrl) setTimeout(() => location.assign(s.successUrl), 2500);
    } else if (s.status === "submitted") {
      status("Sent. Waiting for the network to confirm…");
      setTimeout(refresh, 2000);
    } else if (s.error && !busy) {
      status(s.error, "bad");
    }
    render();
  }

  async function refresh() { try { show(await api("/session")); } catch (e) { status(e.message, "bad"); } }

  async function pay(w) {
    if (busy) return;
    busy = true;
    for (const b of document.querySelectorAll("button")) b.disabled = true;
    try {
      status("Connecting to " + w.name + "…");
      const account = await nummoWallets.connect(w);
      status("Preparing the transaction…");
      const { transaction, amount } = await api("/transaction", { wallet: account.address });
      for (const dt of $("terms").querySelectorAll("dt")) if (dt.textContent === "Due now") dt.nextSibling.textContent = amount + " USDC";
      status("Approve in " + w.name + "…");
      const signedTransaction = await nummoWallets.sign(w, account, transaction, session.network);
      status("Sending…");
      show(await api("/submit", { signedTransaction }));
    } catch (e) {
      // The code or the trial could not be used: show the new price before anything is signed.
      if (e && (e.code === "discount_not_available" || e.code === "trial_not_available")) await refresh();
      status(e && e.message ? e.message : String(e), "bad");
    } finally {
      busy = false;
      for (const b of document.querySelectorAll("button")) b.disabled = false;
    }
  }

  $("code").onsubmit = async (ev) => {
    ev.preventDefault();
    const code = $("code-input").value.trim();
    if (busy || !code) return;
    busy = true;
    try {
      const s = await api("/discount", { code });
      $("code-input").value = "";
      show(s);
      status("Code applied.", "ok");
    } catch (e) { status(e.message || String(e), "bad"); } finally { busy = false; }
  };

  refresh();
})();
</script>
</body>
</html>`;
