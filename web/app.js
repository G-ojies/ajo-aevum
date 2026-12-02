import { ethers } from 'https://cdn.jsdelivr.net/npm/ethers@6.13.4/dist/ethers.min.js';

// ---------------------------------------------------------------- config
const CHAIN_ID = 44005;
const RPC = 'https://rpc-test.qday.info';
const EXPLORER = 'https://explorer-test.qday.info';
const AJO = '0x50d52B0f0c2ae3Aca0Fe20F745C2D2d0A538C5DA';
const TUSD8 = '0x456569838f1d43009A91ebA4263147Afd7233483';
const FAUCET = 'https://discord.gg/bYPhjmrSfK';

const AJO_ABI = [
  'function circleCount() view returns (uint256)',
  'function getCircle(uint256) view returns (address creator, address token, uint256 contribution, uint256 lateFee, uint256 roundSecs, uint256 graceSecs, uint256 capacity, uint8 state, uint256 round, uint16 paidMask, uint256 startTs, uint256 pot, uint256 totalPaidOut, string name)',
  'function getMembers(uint256) view returns (address[] members, uint8[] order, uint8[] missed)',
  'function mandates(uint256, address) view returns (address agent, uint96 maxPerPull, uint96 totalCap, uint96 spent, uint64 expiry, bool active)',
  'function owed(uint256, address) view returns (uint256 amount, bool late)',
  'function createCircle(string name, address token, uint96 contribution, uint96 lateFee, uint32 roundSecs, uint32 graceSecs, uint8 capacity) returns (uint256)',
  'function join(uint256 id)',
  'function start(uint256 id)',
  'function contribute(uint256 id)',
  'function payout(uint256 id)',
  'function grantMandate(uint256 id, address agent, uint96 maxPerPull, uint96 totalCap, uint64 expiry)',
  'function revokeMandate(uint256 id)',
  'function collect(uint256 id, address member)',
  'event CircleCreated(uint256 indexed id, address indexed creator, address token, uint256 contribution, uint256 capacity, string name)',
  'event Joined(uint256 indexed id, address indexed member, uint256 index)',
  'event Started(uint256 indexed id, uint256 startTs, uint8[] order)',
  'event Contributed(uint256 indexed id, uint256 indexed round, address indexed member, uint256 amount, bool late, address by)',
  'event PaidOut(uint256 indexed id, uint256 indexed round, address indexed recipient, uint256 amount, uint16 missedMask)',
  'event Finished(uint256 indexed id, uint256 totalPaidOut)',
  'event MandateGranted(uint256 indexed id, address indexed member, address indexed agent, uint256 maxPerPull, uint256 totalCap, uint256 expiry)',
  'event MandateRevoked(uint256 indexed id, address indexed member, address indexed agent)',
  'error BadName()', 'error BadAmount()', 'error BadCapacity()', 'error BadSchedule()', 'error NoCircle()', 'error NotForming()',
  'error NotActive()', 'error AlreadyMember()', 'error NotMember()', 'error CircleFull()', 'error NotCreator()',
  'error NotEnoughMembers()', 'error AlreadyPaid()', 'error RoundNotReady()', 'error TransferFailed()', 'error AmountMismatch()',
  'error Reentrancy()', 'error NoMandate()', 'error NotAgent()', 'error MandateExpired()', 'error OverPullCap()',
  'error OverTotalCap()', 'error BadMandate()',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

// Plain-language versions of the contract's errors.
const ERRORS = {
  BadName: 'The circle name must be 1 to 32 characters.',
  BadAmount: 'The contribution must be above 0, and the late fee cannot be more than the contribution.',
  BadCapacity: 'A circle needs between 2 and 12 members.',
  BadSchedule: 'A round must be at least 1 minute, and the grace period cannot be longer than a round.',
  NoCircle: 'That circle does not exist.',
  NotForming: 'This circle has already started, so nobody can join it now.',
  NotActive: 'This circle is not running (it has not started yet, or it has finished).',
  AlreadyMember: 'You are already in this circle.',
  NotMember: 'This wallet is not a member of the circle.',
  CircleFull: 'This circle is full.',
  NotCreator: 'Only the person who created the circle can start it.',
  NotEnoughMembers: 'A circle needs at least 2 members before it can start.',
  AlreadyPaid: 'This round is already paid for that member.',
  RoundNotReady: 'Not yet: the round pays out when everyone has paid, or after the due time plus the grace period.',
  TransferFailed: 'The tUSD8 transfer failed. Check the balance and that the contract is allowed to take that much.',
  AmountMismatch: 'The token did not deliver the exact amount (fee-on-transfer tokens are refused).',
  Reentrancy: 'Refused: re-entrant call.',
  NoMandate: 'Refused: there is no active autopay for this member. It was never set up, or it was revoked.',
  NotAgent: 'Refused: only the agent named in the autopay can collect.',
  MandateExpired: 'Refused: this autopay has expired.',
  OverPullCap: 'Refused: this collection is above the per-round limit the member set (for example, it would include a late fee).',
  OverTotalCap: 'Refused: this collection would go over the total limit the member set.',
  BadMandate: 'Autopay limits are not valid: the agent must be another address, the per-round limit at least the contribution, the total at least the per-round limit, and the end date in the future.',
};

// ---------------------------------------------------------------- state
const provider = new ethers.JsonRpcProvider(RPC, { chainId: CHAIN_ID, name: 'aevum-testnet' }, { staticNetwork: true });
const iface = new ethers.Interface(AJO_ABI);
const ajoRead = new ethers.Contract(AJO, AJO_ABI, provider);
const tokenMeta = new Map(); // address -> {symbol, decimals}
const S = {
  mode: null,          // 'local' | 'injected'
  signer: null,
  me: null,
  injectedChain: null,
  chainOffset: 0,      // chain time minus local time, seconds
  block: 0,
  logs: [],
  logsAt: 0,
  busy: false,
};
const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked: keep going in memory */ } },
};
let memWallets = store.get('ajo.wallets', []);
const saveWallets = () => store.set('ajo.wallets', memWallets);
const addrCache = new Map();
const addrOf = (w) => { if (!addrCache.has(w.pk)) addrCache.set(w.pk, new ethers.Wallet(w.pk).address); return addrCache.get(w.pk); };

// ---------------------------------------------------------------- helpers
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (a) => a ? a.slice(0, 6) + '…' + a.slice(-4) : '';
const same = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();
const now = () => Math.floor(Date.now() / 1000) + S.chainOffset;
const txLink = (h, text) => `<a href="${EXPLORER}/tx/${h}" target="_blank" rel="noopener">${text || short(h)} ↗</a>`;
const addrLink = (a) => `<a class="mono" href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${short(a)}</a>`;

function nameOf(a) {
  if (!a) return '';
  const w = memWallets.find((x) => same(addrOf(x), a));
  const you = same(a, S.me) ? ' (you)' : '';
  return w ? `${esc(w.label)}${you}` : `<span class="mono">${short(a)}</span>${you}`;
}

async function meta(token) {
  const k = token.toLowerCase();
  if (!tokenMeta.has(k)) {
    const c = new ethers.Contract(token, ERC20_ABI, provider);
    const [symbol, decimals] = await Promise.all([c.symbol().catch(() => 'tokens'), c.decimals().catch(() => 18)]);
    tokenMeta.set(k, { symbol, decimals: Number(decimals) });
  }
  return tokenMeta.get(k);
}
function fmt(v, m, withSym = true) {
  const s = ethers.formatUnits(v, m.decimals);
  const [i, f = ''] = s.split('.');
  const frac = f.replace(/0+$/, '');
  const shown = Number(i).toLocaleString('en-US') + (frac ? '.' + frac.padEnd(2, '0').slice(0, Math.max(2, Math.min(frac.length, m.decimals))) : '.00');
  return withSym ? `${shown} ${esc(m.symbol)}` : shown;
}
function dur(secs) {
  secs = Math.max(0, Math.round(Number(secs)));
  if (secs < 90) return `${secs}s`;
  const m = Math.round(secs / 60); if (m < 90) return `${m} min`;
  const h = secs / 3600; if (h < 48) return `${+h.toFixed(1)} h`;
  return `${+(secs / 86400).toFixed(1)} days`;
}
function when(ts) {
  return new Date(Number(ts) * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function toast(html, kind = '', ms = 6000) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`; el.innerHTML = html;
  $('#toasts').appendChild(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}
function explain(e) {
  const data = e?.data || e?.info?.error?.data || e?.error?.data || e?.revert?.data;
  if (e?.revert?.name && ERRORS[e.revert.name]) return ERRORS[e.revert.name];
  if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
    try { const p = iface.parseError(data); if (p && ERRORS[p.name]) return ERRORS[p.name]; } catch { /* not ours */ }
  }
  const msg = e?.shortMessage || e?.message || String(e);
  if (/user rejected|denied|ACTION_REJECTED/i.test(msg)) return 'You cancelled it in your wallet.';
  if (/insufficient funds/i.test(msg)) return 'Not enough tQDAY for gas. Get free test funds from the QDay faucet.';
  return msg.slice(0, 220);
}

// Send a transaction with clear status: confirm, sent, done or the plain-language reason it was refused.
async function send(label, fn) {
  if (S.busy) return false;
  S.busy = true; render();
  const t = toast(`<b>${esc(label)}</b><br>${S.mode === 'injected' ? 'Confirm in your wallet…' : 'Sending…'}`, 'wait', 0);
  try {
    const tx = await fn();
    t.innerHTML = `<b>${esc(label)}</b><br>Sent, waiting for the block… ${txLink(tx.hash)}`;
    let rc = null;
    for (let i = 0; i < 40 && !rc; i++) {
      try { rc = await tx.wait(); } catch (err) {
        if (err?.code === 'CALL_EXCEPTION') { rc = err.receipt || { status: 0 }; break; }
        await new Promise((r) => setTimeout(r, 3000)); // RPC hiccup: ask again
        rc = await provider.getTransactionReceipt(tx.hash).catch(() => null);
      }
    }
    if (!rc) { t.remove(); toast(`<b>${esc(label)}</b>: sent, but the testnet has not confirmed it yet. ${txLink(tx.hash)}`, 'wait', 12000); return false; }
    t.remove();
    if (rc.status !== 1) { toast(`<b>${esc(label)}</b>: reverted on chain. ${txLink(tx.hash)}`, 'bad', 12000); return false; }
    toast(`<b>${esc(label)}</b>: done. ${txLink(tx.hash, 'View on explorer')}`, 'ok', 9000);
    S.logsAt = 0;
    return true;
  } catch (e) {
    t.remove();
    toast(`<b>${esc(label)}</b>: ${esc(explain(e))}`, 'bad', 12000);
    return false;
  } finally {
    S.busy = false; await refresh();
  }
}

// ---------------------------------------------------------------- wallet
async function useLocal(i) {
  const w = memWallets[i]; if (!w) return;
  S.mode = 'local'; S.signer = new ethers.Wallet(w.pk, provider); S.me = S.signer.address;
  store.set('ajo.active', { mode: 'local', i });
  await refresh();
}
async function useInjected() {
  if (!window.ethereum) return toast('No browser wallet found. Use a test wallet in this browser instead.', 'bad');
  try {
    const bp = new ethers.BrowserProvider(window.ethereum);
    await bp.send('eth_requestAccounts', []);
    S.injectedChain = Number((await bp.getNetwork()).chainId);
    S.mode = 'injected'; S.signer = await bp.getSigner(); S.me = await S.signer.getAddress();
    store.set('ajo.active', { mode: 'injected' });
    if (!window.__ajoHooked) {
      window.__ajoHooked = true;
      window.ethereum.on?.('chainChanged', () => useInjected());
      window.ethereum.on?.('accountsChanged', () => useInjected());
    }
  } catch (e) { toast(esc(explain(e)), 'bad'); }
  await refresh();
}
async function switchChain() {
  const hex = '0x' + CHAIN_ID.toString(16);
  try { await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] }); }
  catch (e) {
    if (e?.code === 4902 || /Unrecognized|not added/i.test(e?.message || '')) {
      await window.ethereum.request({ method: 'wallet_addEthereumChain', params: [{
        chainId: hex, chainName: 'QDay Aevum Testnet', rpcUrls: [RPC], blockExplorerUrls: [EXPLORER],
        nativeCurrency: { name: 'tQDAY', symbol: 'tQDAY', decimals: 18 } }] });
    } else toast(esc(explain(e)), 'bad');
  }
  await useInjected();
}
function newLocal(label, pk) {
  const w = pk ? new ethers.Wallet(pk.trim().startsWith('0x') ? pk.trim() : '0x' + pk.trim()) : ethers.Wallet.createRandom();
  if (memWallets.some((x) => same(addrOf(x), w.address))) return toast('That wallet is already here.', 'bad');
  memWallets.push({ label: (label || `Wallet ${memWallets.length + 1}`).slice(0, 20), pk: w.privateKey });
  saveWallets(); useLocal(memWallets.length - 1);
}

async function renderWallet() {
  const el = $('#wallet');
  const locals = memWallets.map((w, i) => `<button class="${S.mode === 'local' && same(addrOf(w), S.me) ? 'on' : ''}" data-act="pick" data-i="${i}">${esc(w.label)}</button>`).join('');
  if (!S.me) {
    el.innerHTML = `
      <div class="row spread"><div><h2>Connect a wallet</h2><p class="muted small" style="margin:2px 0 0">Use your own wallet, or a test wallet kept in this browser.</p></div></div>
      <div class="row" style="margin-top:12px">
        ${window.ethereum ? '<button class="primary" data-act="injected">Connect browser wallet</button>' : ''}
        <button class="${window.ethereum ? '' : 'primary'}" data-act="newlocal">Create a test wallet</button>
        ${locals ? `<span class="muted small">or use:</span><div class="walletpick">${locals}</div>` : ''}
      </div>
      ${importForm()}`;
    return;
  }
  const t = new ethers.Contract(TUSD8, ERC20_ABI, provider);
  const [m, gas, bal] = await Promise.all([meta(TUSD8), provider.getBalance(S.me), t.balanceOf(S.me)]);
  const wrongChain = S.mode === 'injected' && S.injectedChain !== CHAIN_ID;
  const empty = gas === 0n || bal === 0n;
  el.innerHTML = `
    <div class="row spread">
      <div>
        <div class="muted small">${S.mode === 'injected' ? 'Browser wallet' : 'Test wallet in this browser'}</div>
        <div class="row" style="gap:8px"><b style="font-size:17px">${S.mode === 'local' ? esc(memWallets.find((w) => same(addrOf(w), S.me))?.label || '') : 'Connected'}</b>
          ${addrLink(S.me)} <button class="link small" data-act="copy" data-v="${S.me}">Copy</button></div>
      </div>
      <div class="row">
        <span class="pill ${bal > 0n ? 'acc' : ''}">${fmt(bal, m)}</span>
        <span class="pill">${(+ethers.formatEther(gas)).toFixed(4)} tQDAY gas</span>
      </div>
    </div>
    ${wrongChain ? `<p class="pill warn" style="margin-top:10px">Your wallet is on another network.</p> <button class="primary" data-act="switch">Switch to Aevum testnet</button>` : ''}
    ${empty ? `<p class="small" style="margin:12px 0 0">Need test funds? Join the <a href="${FAUCET}" target="_blank" rel="noopener">QDay Discord</a> and type <span class="mono">/faucet ${S.me}</span> in #faucet. It sends tQDAY for gas and tUSD8.</p>` : ''}
    <div class="row" style="margin-top:12px">
      ${locals ? `<div class="walletpick">${locals}</div>` : ''}
      <button class="ghost small" data-act="newlocal">+ Test wallet</button>
      ${window.ethereum && S.mode !== 'injected' ? '<button class="ghost small" data-act="injected">Use browser wallet</button>' : ''}
      <button class="ghost small" data-act="logout">Disconnect</button>
    </div>
    ${importForm()}`;
}
function importForm() {
  return `<details style="margin-top:12px"><summary>Import a test wallet key</summary>
    <p class="small muted">Testnet only. The key stays in this browser's storage. Never paste a key that holds real money.</p>
    <div class="grid2"><div><label for="impname">Name</label><input id="impname" placeholder="e.g. Bisi" maxlength="20"></div>
    <div><label for="impkey">Private key</label><input id="impkey" class="mono" placeholder="0x…" autocomplete="off" spellcheck="false"></div></div>
    <button style="margin-top:10px" data-act="import">Import</button></details>`;
}

// ---------------------------------------------------------------- data
async function loadCircle(id) {
  const c = await ajoRead.getCircle(id);
  const m = await meta(c.token);
  return { id: Number(id), creator: c.creator, token: c.token, contribution: c.contribution, lateFee: c.lateFee,
    roundSecs: Number(c.roundSecs), graceSecs: Number(c.graceSecs), capacity: Number(c.capacity), state: Number(c.state),
    round: Number(c.round), paidMask: Number(c.paidMask), startTs: Number(c.startTs), pot: c.pot, totalPaidOut: c.totalPaidOut,
    name: c.name, meta: m };
}
async function loadLogs() {
  if (Date.now() - S.logsAt < 15000) return S.logs;
  try {
    const r = await fetch(`${EXPLORER}/api?module=logs&action=getLogs&address=${AJO}&fromBlock=0&toBlock=latest`);
    const j = await r.json();
    S.logs = (j.result || []).map((l) => {
      try { const p = iface.parseLog({ topics: l.topics.filter(Boolean), data: l.data }); return { ...p, tx: l.transactionHash, ts: parseInt(l.timeStamp, 16), block: parseInt(l.blockNumber, 16), li: parseInt(l.logIndex || '0x0', 16) }; }
      catch { return null; }
    }).filter(Boolean);
    S.logsAt = Date.now();
  } catch { /* explorer down: the circle view still works from the contract */ }
  return S.logs;
}

// ---------------------------------------------------------------- views
const STATE = ['Forming', 'Active', 'Finished'];
const STATE_PILL = ['warn', 'ok', ''];

async function viewList() {
  const n = Number(await ajoRead.circleCount());
  const cs = await Promise.all([...Array(n).keys()].reverse().map((i) => loadCircle(i)));
  const mine = S.me ? await Promise.all(cs.map((c) => ajoRead.getMembers(c.id).then((r) => r.members.some((a) => same(a, S.me))))) : [];
  const cards = cs.map((c, k) => `
    <button class="ccard" data-go="#/c/${c.id}">
      <div class="row spread"><span class="pill ${STATE_PILL[c.state]}">${STATE[c.state]}</span>${mine[k] ? '<span class="pill acc">You are in it</span>' : `<span class="muted small">#${c.id}</span>`}</div>
      <h3>${esc(c.name)}</h3>
      <dl>
        <dt>Each round</dt><dd>${fmt(c.contribution, c.meta)}</dd>
        <dt>Round length</dt><dd>${dur(c.roundSecs)}</dd>
        <dt>Members</dt><dd>${c.state === 0 ? 'up to ' + c.capacity : c.capacity}</dd>
        <dt>Progress</dt><dd>${c.state === 0 ? 'not started' : c.state === 2 ? 'all rounds paid' : `round ${c.round + 1}`}</dd>
      </dl>
    </button>`).join('');
  return `
    <section class="card">
      <div class="row spread"><div><h2>Circles</h2><p class="muted small" style="margin:2px 0 0">Every circle on the contract. Open one to join, pay or set up autopay.</p></div>
      <button class="primary" data-go="#/new">Start a circle</button></div>
    </section>
    ${n ? `<div class="circles">${cards}</div>` : '<div class="card empty">No circles yet. Start the first one.</div>'}
    <section class="card">
      <h2>How autopay stays safe</h2>
      <div class="grid2" style="margin-top:8px">
        <p class="small" style="margin:0"><b>One named agent.</b> Only the address you name can collect for you, only in that circle.</p>
        <p class="small" style="margin:0"><b>Hard limits.</b> A cap per round and a lifetime cap. Set the round cap to the contribution and the agent can never charge you a late fee.</p>
        <p class="small" style="margin:0"><b>Revoke any time.</b> One transaction and the next collection is refused on chain.</p>
        <p class="small" style="margin:0"><b>The agent never holds money.</b> tUSD8 moves straight from you to the circle.</p>
      </div>
    </section>`;
}

function viewNew() {
  return `
    <section class="card">
      <h2>Start a circle</h2>
      <p class="muted small" style="margin:2px 0 8px">You join it as the first member. Paid in tUSD8 on the Aevum testnet.</p>
      <form id="newform" class="grid2" autocomplete="off">
        <div><label for="f-name">Name <span class="hint">(1 to 32 characters)</span></label><input id="f-name" maxlength="32" required placeholder="e.g. Oja Oba traders"></div>
        <div><label for="f-cap">Members <span class="hint">(2 to 12)</span></label><input id="f-cap" type="number" min="2" max="12" value="3" required></div>
        <div><label for="f-amt">Each member pays per round <span class="hint">(tUSD8)</span></label><input id="f-amt" type="number" min="0.000001" step="any" value="0.5" required></div>
        <div><label for="f-fee">Late fee <span class="hint">(tUSD8, at most the contribution)</span></label><input id="f-fee" type="number" min="0" step="any" value="0.1"></div>
        <div><label for="f-len">Round length</label><div class="inline"><input id="f-len" type="number" min="1" step="any" value="1" required>
          <select id="f-lenu"><option value="60">minutes</option><option value="3600">hours</option><option value="86400" selected>days</option><option value="604800">weeks</option></select></div></div>
        <div><label for="f-grace">Grace before an unpaid round can be paid out</label><div class="inline"><input id="f-grace" type="number" min="0" step="any" value="12">
          <select id="f-graceu"><option value="60">minutes</option><option value="3600" selected>hours</option><option value="86400">days</option></select></div></div>
        <div style="grid-column:1/-1" class="row"><button class="primary" type="submit" ${S.me ? '' : 'disabled'}>Create circle</button>
          <button type="button" class="ghost" data-go="#/">Cancel</button>${S.me ? '' : '<span class="why">Connect a wallet first.</span>'}</div>
      </form>
    </section>`;
}

async function viewCircle(id) {
  const logsP = loadLogs();
  const [c, r] = await Promise.all([loadCircle(id), ajoRead.getMembers(id)]);
  const members = [...r.members], order = [...r.order].map(Number), missed = [...r.missed].map(Number);
  const m = c.meta;
  const n = members.length;
  const myIdx = S.me ? members.findIndex((a) => same(a, S.me)) : -1;
  const [mand, myOwed] = await Promise.all([
    Promise.all(members.map((a) => ajoRead.mandates(id, a))),
    c.state === 1 && myIdx >= 0 ? ajoRead.owed(id, S.me) : Promise.resolve([0n, false]),
  ]);
  const token = new ethers.Contract(c.token, ERC20_ABI, provider);
  const t = now();
  const due = c.startTs + (c.round + 1) * c.roundSecs;
  const full = (1 << n) - 1;
  const allPaid = c.paidMask === full;
  const paid = (i) => (c.paidMask & (1 << i)) !== 0;
  const recipient = c.state === 1 ? members[order[c.round]] : null;

  // round order
  let orderHtml = '';
  if (c.state > 0) {
    orderHtml = `<ol class="order">${[...order].map((mi, r) => {
      const cls = c.state === 2 || r < c.round ? 'done' : r === c.round ? 'now' : '';
      const tag = cls === 'done' ? '<span class="pill ok">Paid out</span>' : cls === 'now' ? `<span class="pill acc">This round · pot ${fmt(c.pot, m)}</span>` : `<span class="muted small">${when(c.startTs + (r + 1) * c.roundSecs)}</span>`;
      return `<li class="${cls}"><span class="rn">Round ${r + 1}</span><span>${nameOf(members[mi])}</span>${tag}</li>`;
    }).join('')}</ol>`;
  }

  // status line
  let status = '';
  if (c.state === 0) status = `Waiting for members: ${n} of ${c.capacity} have joined. The creator starts it when ready, and the payout order is drawn on chain.`;
  else if (c.state === 2) status = `Finished. ${fmt(c.totalPaidOut, m)} paid out in total.`;
  else if (t <= due) status = `Round ${c.round + 1} of ${n} is due in <b data-count="${due}">${dur(due - t)}</b>. Paying after that adds the late fee of ${fmt(c.lateFee, m)}.`;
  else if (t <= due + c.graceSecs) status = `Round ${c.round + 1} is overdue. Unpaid members now owe the late fee. Anyone can pay the round out in <b data-count="${due + c.graceSecs}">${dur(due + c.graceSecs - t)}</b>, and unpaid members are then recorded as missed.`;
  else status = `Round ${c.round + 1} is past its due time and grace period: anyone can pay it out now.`;

  // members table
  const rows = members.map((a, i) => {
    const md = mand[i];
    const pos = c.state > 0 ? [...order].indexOf(i) + 1 : '–';
    const ap = md.active && Number(md.expiry) > t
      ? `<span class="pill ok">On</span> <span class="small">agent ${nameOf(md.agent)}<br><span class="muted">${fmt(md.maxPerPull, m, false)} a round, ${fmt(md.spent, m, false)} of ${fmt(md.totalCap, m)} used, until ${when(md.expiry)}</span></span>`
      : md.active ? '<span class="pill warn">Expired</span>' : (md.agent !== ethers.ZeroAddress ? '<span class="pill bad">Revoked</span>' : '<span class="muted small">Off</span>');
    const st = c.state !== 1 ? '–' : paid(i) ? '<span class="pill ok">Paid</span>' : t > due ? '<span class="pill bad">Late</span>' : '<span class="pill warn">Not yet</span>';
    return `<tr><td>${nameOf(a)}${same(a, c.creator) ? ' <span class="muted small">creator</span>' : ''}</td><td>${pos}</td><td>${st}</td><td>${ap}</td><td>${Number(missed[i]) || 0}</td></tr>`;
  }).join('');

  // actions for the connected wallet
  const acts = [];
  if (c.state === 2) acts.push(`<p class="why">This circle has finished: every member received a pot. ${fmt(c.totalPaidOut, m)} paid out in total.</p><button class="primary" data-go="#/new">Start a new circle</button>`);
  else if (!S.me) acts.push('<p class="why">Connect a wallet above to join, pay or set up autopay.</p>');
  else {
    if (c.state === 0) {
      if (myIdx < 0) acts.push(n < c.capacity ? `<button class="primary" data-act="join" data-id="${id}">Join this circle</button><p class="why">Joining is free. You pay ${fmt(c.contribution, m)} each round once it starts.</p>` : '<p class="why">This circle is full.</p>');
      else acts.push('<p class="why">You are in. Waiting for the creator to start it.</p>');
      if (same(S.me, c.creator)) acts.push(`<button ${n >= 2 ? 'class="primary"' : 'disabled'} data-act="start" data-id="${id}">Start the circle and draw the order</button>${n < 2 ? '<p class="why">Needs at least 2 members.</p>' : ''}`);
    }
    if (c.state === 1 && myIdx >= 0) {
      const [amt, late] = myOwed;
      if (amt > 0n) acts.push(`<button class="primary" data-act="pay" data-id="${id}" data-amt="${amt}">Pay ${fmt(amt, m)} for round ${c.round + 1}</button><p class="why">${late ? `Includes the ${fmt(c.lateFee, m)} late fee.` : 'If the contract is not yet allowed to take it, your wallet asks for that first (2 steps).'}</p>`);
      else acts.push(`<p><span class="pill ok">You have paid round ${c.round + 1}</span></p>`);
    }
    if (c.state !== 2 && myIdx >= 0) {
      const md = mand[myIdx];
      if (md.active && Number(md.expiry) > t) {
        acts.push(`<div class="step"><div><b>Autopay is on</b><p class="why" style="margin:2px 0 6px">${nameOf(md.agent)} may collect up to ${fmt(md.maxPerPull, m)} a round, ${fmt(md.totalCap - md.spent, m)} left in total, until ${when(md.expiry)}.</p>
          <button class="danger" data-act="revoke" data-id="${id}">Revoke autopay</button></div></div>`);
      } else {
        const left = BigInt(n - c.round);
        const agents = memWallets.map((w) => new ethers.Wallet(w.pk)).filter((w) => !same(w.address, S.me));
        acts.push(`<details ${md.agent === ethers.ZeroAddress ? '' : 'open'}><summary>Turn on autopay</summary>
          <p class="why">Let one agent (a keeper bot, a relative, the treasurer) pay your contribution on time. It can never take more than these limits, and you can revoke it at any time.</p>
          <form id="mandform" data-id="${id}" class="grid2">
            <div><label for="m-agent">Agent address</label>
              ${agents.length ? `<select id="m-agentpick"><option value="">Other address…</option>${agents.map((w) => `<option value="${w.address}">${nameOf(w.address)}</option>`).join('')}</select>` : ''}
              <input id="m-agent" class="mono" placeholder="0x…" style="margin-top:6px" required></div>
            <div><label for="m-pull">Most it may take in one round <span class="hint">(${esc(m.symbol)})</span></label><input id="m-pull" type="number" step="any" value="${ethers.formatUnits(c.contribution, m.decimals)}" required>
              <p class="why" style="margin:4px 0 0">Equal to the contribution means it can never pay a late fee for you.</p></div>
            <div><label for="m-total">Most it may take in total <span class="hint">(${esc(m.symbol)})</span></label><input id="m-total" type="number" step="any" value="${ethers.formatUnits(c.contribution * left, m.decimals)}" required></div>
            <div><label for="m-days">Ends after <span class="hint">(days)</span></label><input id="m-days" type="number" min="0.01" step="any" value="30" required></div>
            <div style="grid-column:1/-1"><button class="primary" type="submit">Turn on autopay</button> <span class="why">Two steps: allow the contract to take up to the total, then record the mandate.</span></div>
          </form></details>`);
      }
    }
    // agent console: members whose mandate names me
    if (c.state === 1) {
      const mine = members.map((a, i) => ({ a, i, md: mand[i] })).filter((x) => x.md.active && same(x.md.agent, S.me));
      const revoked = members.map((a, i) => ({ a, i, md: mand[i] })).filter((x) => !x.md.active && same(x.md.agent, S.me) && !paid(x.i));
      for (const x of revoked) {
        acts.push(`<div><button data-act="collect" data-id="${id}" data-member="${x.a}">Try to collect from ${nameOf(x.a)} anyway</button>
          <p class="why">${nameOf(x.a)} revoked your autopay. The contract will refuse this, whatever the agent tries.</p></div>`);
      }
      for (const x of mine) {
        if (paid(x.i)) { acts.push(`<p class="why">You are ${nameOf(x.a)}'s autopay agent. They have paid this round.</p>`); continue; }
        const [[amt], bal, alw] = await Promise.all([ajoRead.owed(id, x.a), token.balanceOf(x.a), token.allowance(x.a, AJO)]);
        let why = '';
        if (Number(x.md.expiry) <= t) why = 'The mandate has expired.';
        else if (amt > x.md.maxPerPull) why = `It is ${fmt(amt, m)} with the late fee, above their ${fmt(x.md.maxPerPull, m)} per-round limit.`;
        else if (x.md.spent + amt > x.md.totalCap) why = 'It would go over their total limit.';
        else if (bal < amt) why = 'Their tUSD8 balance is too low.';
        else if (alw < amt) why = 'They have not allowed the contract to take that much.';
        acts.push(`<div><button ${why ? '' : 'class="primary"'} data-act="collect" data-id="${id}" data-member="${x.a}">Collect ${fmt(amt, m)} from ${nameOf(x.a)} (autopay agent)</button>
          ${why ? `<p class="why">The contract will refuse this: ${esc(why)} You can still send it to see the refusal on chain.</p>` : '<p class="why">Within their limits. The money moves from them straight to the circle.</p>'}</div>`);
      }
    }
  }
  if (c.state === 1) {
    const ready = allPaid || t > due + c.graceSecs;
    acts.push(`<div><button ${ready ? 'class="primary"' : ''} data-act="payout" data-id="${id}">Pay out round ${c.round + 1}: ${fmt(c.pot, m)} to ${nameOf(recipient)}</button>
      <p class="why">${ready ? (allPaid ? 'Everyone has paid. Anyone can trigger the payout.' : 'Grace period is over. Unpaid members will be recorded as missed.') : `Opens when everyone has paid, or at ${when(due + c.graceSecs)} for an incomplete round. Sending it earlier is refused.`}</p></div>`);
  }

  // activity
  const logs = (await logsP).filter((l) => Number(l.args.id) === id).sort((a, b) => b.block - a.block || b.li - a.li).slice(0, 40);
  const feed = logs.map((l) => {
    const a = l.args; let s = '';
    switch (l.name) {
      case 'CircleCreated': s = `${nameOf(a.creator)} created the circle`; break;
      case 'Joined': s = `${nameOf(a.member)} joined`; break;
      case 'Started': s = 'Started. Payout order drawn on chain'; break;
      case 'Contributed': s = `${nameOf(a.member)} paid ${fmt(a.amount, m)} for round ${Number(a.round) + 1}${a.late ? ' (late)' : ''}${same(a.by, a.member) ? '' : `, collected by autopay agent ${nameOf(a.by)}`}`; break;
      case 'PaidOut': { const miss = members.filter((_, i) => Number(a.missedMask) & (1 << i)); s = `Round ${Number(a.round) + 1} paid out: ${fmt(a.amount, m)} to ${nameOf(a.recipient)}${miss.length ? `. Missed: ${miss.map(nameOf).join(', ')}` : ''}`; break; }
      case 'Finished': s = `Circle finished. ${fmt(a.totalPaidOut, m)} paid out in total`; break;
      case 'MandateGranted': s = `${nameOf(a.member)} turned on autopay for ${nameOf(a.agent)}: up to ${fmt(a.maxPerPull, m)} a round, ${fmt(a.totalCap, m)} in total`; break;
      case 'MandateRevoked': s = `${nameOf(a.member)} revoked autopay for ${nameOf(a.agent)}`; break;
    }
    return `<li><span>${s}</span><span class="small muted" style="white-space:nowrap">${when(l.ts)} · ${txLink(l.tx, 'tx')}</span></li>`;
  }).join('');

  return `
    <button class="ghost back" data-go="#/">← All circles</button>
    <section class="card">
      <div class="row spread"><div><span class="pill ${STATE_PILL[c.state]}">${STATE[c.state]}</span> <span class="muted small">Circle #${id}</span>
        <h2 style="font-size:22px;margin-top:6px">${esc(c.name)}</h2></div></div>
      <p style="margin:10px 0 0" data-status>${status}</p>
      <div class="stats">
        <div class="stat"><b>${fmt(c.contribution, m, false)}</b><span>${esc(m.symbol)} each round</span></div>
        <div class="stat"><b>${fmt(c.contribution * BigInt(c.state === 0 ? c.capacity : n), m, false)}</b><span>${esc(m.symbol)} pot when everyone pays</span></div>
        <div class="stat"><b>${dur(c.roundSecs)}</b><span>per round, ${dur(c.graceSecs)} grace</span></div>
        <div class="stat"><b>${fmt(c.lateFee, m, false)}</b><span>${esc(m.symbol)} late fee</span></div>
      </div>
    </section>
    <div class="grid2">
      <section class="card"><h2>What you can do</h2><div class="act" style="margin-top:10px">${acts.join('')}</div></section>
      <section class="card"><h2>Payout order</h2>${orderHtml || '<p class="why">Drawn on chain when the circle starts.</p>'}</section>
    </div>
    <section class="card"><h2>Members</h2><div class="tablewrap"><table>
      <thead><tr><th>Member</th><th>Payout round</th><th>This round</th><th>Autopay</th><th>Missed</th></tr></thead><tbody>${rows}</tbody></table></div></section>
    <section class="card"><h2>On-chain activity</h2>${feed ? `<ul class="feed">${feed}</ul>` : '<p class="why">No events yet.</p>'}
      <p class="small muted" style="margin:10px 0 0">Every line links to its transaction on the QDay explorer.</p></section>`;
}

// ---------------------------------------------------------------- render loop
let rendering = false, pending = false;
async function render() {
  if (rendering) { pending = true; return; }
  rendering = true; document.body.dataset.ready = '0';
  try {
    await renderWallet().catch((e) => { console.warn('wallet', e); });
    const h = location.hash || '#/';
    let html;
    if (h.startsWith('#/c/')) html = await viewCircle(Number(h.slice(4)));
    else if (h === '#/new') html = viewNew();
    else html = await viewList();
    // keep open forms and their values across refreshes
    const keep = [...document.querySelectorAll('#view input, #view select')].map((e) => [e.id, e.value]);
    const opened = [...document.querySelectorAll('#view details')].map((d) => d.open);
    const focus = document.activeElement?.id;
    $('#view').innerHTML = html;
    $('#hero').style.display = h === '#/' || h === '' ? '' : 'none';
    for (const [k, v] of keep) { const e = k && document.getElementById(k); if (e) e.value = v; }
    document.querySelectorAll('#view details').forEach((d, i) => { if (opened[i]) d.open = true; });
    if (focus) document.getElementById(focus)?.focus();
  } catch (e) {
    console.error(e);
    // The testnet RPC drops requests now and then: keep the last good view and try again shortly.
    if (!$('#view').innerHTML.trim()) $('#view').innerHTML = '<div class="card empty">Reading the circles from the testnet…</div>';
    $('#nettext').textContent = 'Testnet RPC slow, retrying…';
    setTimeout(() => { if (!S.busy) refresh(); }, 3000);
  } finally {
    rendering = false;
    if (pending) { pending = false; render(); } else document.body.dataset.ready = '1';
  }
}
async function refresh() {
  try {
    const b = await provider.getBlock('latest');
    S.block = b.number; S.chainOffset = b.timestamp - Math.floor(Date.now() / 1000);
    $('#netdot').className = 'dot live';
    $('#nettext').textContent = `Aevum testnet · block ${b.number.toLocaleString('en-US')}`;
  } catch {
    $('#netdot').className = 'dot down'; $('#nettext').textContent = 'Testnet RPC unreachable';
  }
  await render();
}
// tick countdowns every second without re-reading the chain
setInterval(() => document.querySelectorAll('[data-count]').forEach((e) => { e.textContent = dur(Number(e.dataset.count) - now()); }), 1000);
setInterval(() => { if (!S.busy && !document.querySelector('#view :focus')) refresh(); }, 12000);

// ---------------------------------------------------------------- events
document.addEventListener('click', async (ev) => {
  const go = ev.target.closest('[data-go]');
  if (go) { location.hash = go.dataset.go; return; }
  const b = ev.target.closest('[data-act]'); if (!b) return;
  const act = b.dataset.act, id = Number(b.dataset.id);
  const ajo = () => new ethers.Contract(AJO, AJO_ABI, S.signer);
  switch (act) {
    case 'injected': return useInjected();
    case 'switch': return switchChain();
    case 'pick': return useLocal(Number(b.dataset.i));
    case 'newlocal': return newLocal(prompt('Name this test wallet (e.g. Ada):', `Wallet ${memWallets.length + 1}`) || undefined);
    case 'import': {
      const k = $('#impkey').value.trim();
      try { newLocal($('#impname').value.trim(), k); } catch { toast('That is not a valid private key.', 'bad'); }
      return;
    }
    case 'logout': S.mode = null; S.signer = null; S.me = null; store.set('ajo.active', null); return refresh();
    case 'copy': navigator.clipboard?.writeText(b.dataset.v); return toast('Address copied.', 'ok', 2500);
    case 'join': return send('Join circle', () => ajo().join(id));
    case 'start': return send('Start circle', () => ajo().start(id));
    case 'revoke': return send('Revoke autopay', () => ajo().revokeMandate(id));
    case 'payout': return send('Pay out round', () => ajo().payout(id));
    case 'collect': return send('Collect (autopay agent)', () => ajo().collect(id, b.dataset.member));
    case 'pay': {
      const c = await ajoRead.getCircle(id);
      const amt = BigInt(b.dataset.amt);
      const tok = new ethers.Contract(c.token, ERC20_ABI, S.signer);
      if ((await tok.allowance(S.me, AJO)) < amt) {
        const ok = await send('Step 1 of 2: allow the contract to take your contribution', () => tok.approve(AJO, amt));
        if (!ok) return;
      }
      return send('Pay this round', () => ajo().contribute(id));
    }
  }
});
document.addEventListener('change', (ev) => {
  if (ev.target.id === 'm-agentpick' && ev.target.value) $('#m-agent').value = ev.target.value;
});
document.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (ev.target.id === 'newform') {
    const m = await meta(TUSD8);
    try {
      const name = $('#f-name').value.trim();
      const amt = ethers.parseUnits($('#f-amt').value || '0', m.decimals);
      const fee = ethers.parseUnits($('#f-fee').value || '0', m.decimals);
      const roundSecs = Math.round(Number($('#f-len').value) * Number($('#f-lenu').value));
      const grace = Math.round(Number($('#f-grace').value || 0) * Number($('#f-graceu').value));
      const cap = Number($('#f-cap').value);
      const problem = !name || new TextEncoder().encode(name).length > 32 ? ERRORS.BadName
        : amt === 0n || fee > amt ? ERRORS.BadAmount
        : cap < 2 || cap > 12 ? ERRORS.BadCapacity
        : roundSecs < 60 || grace > roundSecs ? ERRORS.BadSchedule : '';
      if (problem) return toast(esc(problem), 'bad');
      const before = Number(await ajoRead.circleCount());
      const ok = await send('Create circle', () => new ethers.Contract(AJO, AJO_ABI, S.signer).createCircle(name, TUSD8, amt, fee, roundSecs, grace, cap));
      if (ok) location.hash = `#/c/${before}`;
    } catch (e) { toast(esc(explain(e)), 'bad'); }
  }
  if (ev.target.id === 'mandform') {
    const id = Number(ev.target.dataset.id);
    const c = await loadCircle(id);
    try {
      const agent = $('#m-agent').value.trim();
      if (!ethers.isAddress(agent)) return toast('Enter a valid agent address (0x…).', 'bad');
      const pull = ethers.parseUnits($('#m-pull').value, c.meta.decimals);
      const total = ethers.parseUnits($('#m-total').value, c.meta.decimals);
      const expiry = BigInt(now() + Math.round(Number($('#m-days').value) * 86400));
      if (same(agent, S.me) || pull < c.contribution || total < pull) return toast(esc(ERRORS.BadMandate), 'bad');
      const tok = new ethers.Contract(c.token, ERC20_ABI, S.signer);
      if ((await tok.allowance(S.me, AJO)) < total) {
        const ok = await send('Step 1 of 2: allow the contract to take up to the total', () => tok.approve(AJO, total));
        if (!ok) return;
      }
      await send('Turn on autopay', () => new ethers.Contract(AJO, AJO_ABI, S.signer).grantMandate(id, agent, pull, total, expiry));
    } catch (e) { toast(esc(explain(e)), 'bad'); }
  }
});
window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });

// ---------------------------------------------------------------- boot
$('#contractlink').href = `${EXPLORER}/address/${AJO}`;
const last = store.get('ajo.active', null);
if (last?.mode === 'local' && memWallets[last.i]) useLocal(last.i);
else if (last?.mode === 'injected' && window.ethereum) useInjected();
else refresh();
