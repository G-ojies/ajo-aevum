// Ajo keeper: an autopay agent for Ajo circles on Aevum testnet.
//
// Each tick it reads every active circle, and for every member whose mandate names this agent it decides whether a
// collection is allowed right now: mandate active, not expired, member unpaid, amount within the per-pull cap and the
// remaining total cap, and the member's tUSD8 balance and allowance big enough. Only then does it simulate and send
// `collect`. It then pays out any round that is complete, or past its due time plus grace. Every skip is logged
// with its reason. The agent never holds member funds: collections go straight from the member to the circle.
//
//   KEEPER_KEY_FILE=~/.config/ajo-aevum/keeper.json node keeper.mjs [--once] [--dry-run] [--circle N]
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createPublicClient, createWalletClient, http, defineChain, parseAbi, formatUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const aevum = defineChain({
  id: 44005, name: 'QDay Aevum Testnet', nativeCurrency: { name: 'tQDAY', symbol: 'tQDAY', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL || 'https://rpc-test.qday.info'] } },
  blockExplorers: { default: { name: 'QDay explorer', url: 'https://explorer-test.qday.info' } },
});
const AJO = process.env.AJO || '0x50d52B0f0c2ae3Aca0Fe20F745C2D2d0A538C5DA';
const TICK_MS = Number(process.env.TICK_MS || 20_000);
const MAX_GAS_PRICE = BigInt(process.env.MAX_GAS_PRICE_WEI || 50_000_000_000n); // refuse to send above this
const args = process.argv.slice(2);
const ONCE = args.includes('--once'), DRY = args.includes('--dry-run');
const ONLY = args.includes('--circle') ? BigInt(args[args.indexOf('--circle') + 1]) : null;

const ajoAbi = parseAbi([
  'function circleCount() view returns (uint256)',
  'function getCircle(uint256) view returns (address creator, address token, uint256 contribution, uint256 lateFee, uint256 roundSecs, uint256 graceSecs, uint256 capacity, uint8 state, uint256 round, uint16 paidMask, uint256 startTs, uint256 pot, uint256 totalPaidOut, string name)',
  'function getMembers(uint256) view returns (address[] members, uint8[] order, uint8[] missed)',
  'function mandates(uint256, address) view returns (address agent, uint96 maxPerPull, uint96 totalCap, uint96 spent, uint64 expiry, bool active)',
  'function owed(uint256, address) view returns (uint256 amount, bool late)',
  'function roundDue(uint256) view returns (uint256)',
  'function collect(uint256 id, address member)',
  'function payout(uint256 id)',
]);
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
]);

function loadKey() {
  const file = (process.env.KEEPER_KEY_FILE || `${homedir()}/.config/ajo-aevum/keeper.json`).replace(/^~/, homedir());
  let d = JSON.parse(readFileSync(file, 'utf8')); d = Array.isArray(d) ? d[0] : d;
  return privateKeyToAccount(d.private_key.startsWith('0x') ? d.private_key : `0x${d.private_key}`);
}
const account = loadKey();
const pub = createPublicClient({ chain: aevum, transport: http(undefined, { retryCount: 3, retryDelay: 1500 }) });
const wallet = createWalletClient({ chain: aevum, account, transport: http(undefined, { retryCount: 3, retryDelay: 1500 }) });
const ACTIVE = 1;
const fmt = (v) => formatUnits(v, 6);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);

/** Send one call after simulating it; never throws, returns the receipt or null. */
async function act(label, functionName, fnArgs) {
  if (DRY) { log(`DRY ${label}`); return null; }
  try {
    const gasPrice = await pub.getGasPrice();
    if (gasPrice > MAX_GAS_PRICE) { log(`skip ${label}: gas price ${gasPrice} above cap`); return null; }
    const { request } = await pub.simulateContract({ account, address: AJO, abi: ajoAbi, functionName, args: fnArgs });
    const hash = await wallet.writeContract(request);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    log(`${rc.status === 'success' ? 'ok' : 'REVERTED'} ${label} ${aevum.blockExplorers.default.url}/tx/${hash}`);
    return rc;
  } catch (e) {
    log(`fail ${label}: ${(e.shortMessage || e.message).split('\n')[0]}`);
    return null;
  }
}

/** Why the agent may not collect from this member right now, or null if it may. */
function refusal(m, owedAmt, now, balance, allowance) {
  if (m.agent.toLowerCase() !== account.address.toLowerCase()) return 'mandate names another agent';
  if (!m.active) return 'mandate revoked or never granted';
  if (now > m.expiry) return 'mandate expired';
  if (owedAmt === 0n) return 'already paid this round';
  if (owedAmt > m.maxPerPull) return `owes ${fmt(owedAmt)} > per-pull cap ${fmt(m.maxPerPull)} (late fee not authorised)`;
  if (m.spent + owedAmt > m.totalCap) return `total cap reached (${fmt(m.spent)} of ${fmt(m.totalCap)} spent)`;
  if (balance < owedAmt) return `balance ${fmt(balance)} < ${fmt(owedAmt)}`;
  if (allowance < owedAmt) return `allowance ${fmt(allowance)} < ${fmt(owedAmt)}`;
  return null;
}

async function tickCircle(id, now) {
  const c = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'getCircle', args: [id] });
  if (c[7] !== ACTIVE) return;
  const [token, round, paidMask, graceSecs, name] = [c[1], c[8], c[9], c[5], c[13]];
  const [members] = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'getMembers', args: [id] });
  let paid = paidMask;
  for (let i = 0; i < members.length; i++) {
    if (paid & (1 << i)) continue;
    const who = members[i];
    const [agent, maxPerPull, totalCap, spent, expiry, active] = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'mandates', args: [id, who] });
    if (agent === '0x0000000000000000000000000000000000000000') continue; // pays by hand
    const [owedAmt] = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'owed', args: [id, who] });
    const [balance, allowance] = await Promise.all([
      pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] }),
      pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [who, AJO] }),
    ]);
    const why = refusal({ agent, maxPerPull, totalCap, spent, expiry, active }, owedAmt, now, balance, allowance);
    if (why) { log(`circle ${id} "${name}" round ${round}: skip ${short(who)}: ${why}`); continue; }
    const rc = await act(`collect ${fmt(owedAmt)} from ${short(who)} (circle ${id}, round ${round})`, 'collect', [id, who]);
    if (rc?.status === 'success') paid |= 1 << i;
  }
  const full = (1 << members.length) - 1;
  const due = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'roundDue', args: [id] });
  if (paid === full || now > due + graceSecs) {
    await act(`payout circle ${id} round ${round} (${paid === full ? 'everyone paid' : 'past due + grace'})`, 'payout', [id]);
  } else {
    log(`circle ${id} "${name}" round ${round}: waiting (${members.length - popcount(paid)} unpaid, payout possible after ${new Date(Number(due + graceSecs) * 1000).toISOString()})`);
  }
}
const popcount = (x) => { let n = 0; while (x) { n += x & 1; x >>= 1; } return n; };

async function tick() {
  const block = await pub.getBlock();
  const now = block.timestamp;
  const count = await pub.readContract({ address: AJO, abi: ajoAbi, functionName: 'circleCount' });
  for (let id = 0n; id < count; id++) {
    if (ONLY !== null && id !== ONLY) continue;
    try { await tickCircle(id, now); } catch (e) { log(`circle ${id}: read failed: ${(e.shortMessage || e.message).split('\n')[0]}`); }
  }
}

log(`keeper ${account.address} on Aevum (chain ${aevum.id}), Ajo ${AJO}${DRY ? ' [dry run]' : ''}`);
do {
  try { await tick(); } catch (e) { log(`tick failed: ${(e.shortMessage || e.message).split('\n')[0]}`); }
  if (!ONCE) await new Promise((r) => setTimeout(r, TICK_MS));
} while (!ONCE);
