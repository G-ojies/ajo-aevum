# Ajo on Aevum: savings circles with capped autopay

An **ajo** (also called esusu, susu, chama or a ROSCA) is how millions of people in Nigeria and across Africa save
without a bank. A group agrees an amount; everyone pays it every round; each round the whole pot goes to the next
person in line, until everyone has had a turn. It runs on trust, and it breaks in two places: the person holding the
money, and the member who forgets or stops paying.

Ajo on Aevum puts the circle in a contract on the QDay Aevum testnet, paid in **tUSD8**, and adds **autopay
mandates**: a member can let one named agent (a keeper bot, a relative, the group's treasurer) collect their
contribution on time, but only inside limits the member sets and can cancel at any moment.

- **Nobody holds the pot.** Contributions sit in the contract; `payout` sends each round's pot to that round's
  recipient and nobody else.
- **The order is public.** `start` draws the payout order from the members, the circle id and the previous block
  hash; anyone can recompute it from the `Started` event.
- **One missing member cannot freeze the circle.** After the due time plus a grace period anyone can pay the round
  out; the miss is recorded on chain for everyone to see. Late payers pay a late fee.
- **Autopay without a blank cheque.** A mandate names one agent and has a per-collection cap, a lifetime cap and an
  expiry. It covers one circle only. `revokeMandate` stops it in the next block. The agent never holds the money:
  `collect` moves tUSD8 straight from the member to the circle.

## Live on Aevum testnet

**Try it: [ajo-aevum.vercel.app](https://ajo-aevum.vercel.app)** · **Demo video (2:39): [youtu.be/hxQS6etCPWQ](https://youtu.be/hxQS6etCPWQ)**

| | |
|---|---|
| Network | QDay Aevum testnet, chain id 44005, RPC `https://rpc-test.qday.info` |
| Ajo contract (verified source) | [`0x50d52B0f0c2ae3Aca0Fe20F745C2D2d0A538C5DA`](https://explorer-test.qday.info/address/0x50d52B0f0c2ae3Aca0Fe20F745C2D2d0A538C5DA) |
| Token | tUSD8 [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/token/0x456569838f1d43009A91ebA4263147Afd7233483) (6 decimals) |
| A full circle, every transaction linked | [`demo/run-2026-12-01.md`](demo/run-2026-12-01.md) |

## How it works

```
 member ──approve(tUSD8)──▶ Ajo contract                 (allowance: the contract may pull tUSD8)
 member ──grantMandate(agent, perPull, totalCap, expiry)─▶ Ajo   (mandate: WHO may trigger a pull, HOW MUCH, UNTIL WHEN)

 each round
   member ──contribute()──────────────────────▶ Ajo ◀── tUSD8 from member
   keeper ──collect(member)── checks mandate ─▶ Ajo ◀── tUSD8 from member (never via the keeper)
   anyone ──payout()── all paid, or due + grace passed ──▶ pot ──▶ this round's recipient
                                                          misses recorded on chain

 member ──revokeMandate()──▶ the next collect for that member is refused
```

The ERC-20 allowance goes to the Ajo contract, as with any contract payment. The mandate is what scopes it: only the
named agent may call `collect`, only for that circle, never more than `maxPerPull` in one round or `totalCap` in all,
and only before `expiry`. A member who sets `maxPerPull` to exactly the contribution has said "collect on time, but
never charge me a late fee"; the contract enforces that.

### Contract: `src/Ajo.sol`

| Function | Who | What |
|---|---|---|
| `createCircle(name, token, contribution, lateFee, roundSecs, graceSecs, capacity)` | anyone | new circle; the creator is member 0 |
| `join(id)` | anyone | join a forming circle (up to 12 members) |
| `start(id)` | creator | draw the payout order, round 0 begins |
| `contribute(id)` | member | pay this round (plus the late fee after the due time) |
| `grantMandate(id, agent, maxPerPull, totalCap, expiry)` | member | let `agent` collect for you, within the caps |
| `revokeMandate(id)` | member | stop the mandate immediately |
| `collect(id, member)` | the mandate's agent | pull the member's contribution, checked against the mandate |
| `payout(id)` | anyone | pay the round out when everyone has paid, or after due + grace |
| `getCircle`, `getMembers`, `owed`, `roundDue`, `mandates` | view | state for apps and agents |

Events (`CircleCreated`, `Joined`, `Started`, `Contributed` with `by` = who triggered it, `PaidOut` with the missed
mask, `MandateGranted`, `MandateRevoked`, `Finished`) give a full audit trail.

Safety details: checks-effects-interactions plus a reentrancy guard; every pull checks the amount that actually
arrived, so fee-on-transfer tokens are refused; the late fee can never exceed the contribution; round length, grace
and member count are bounded.

### Web app: `web/`

A static page (plain HTML, CSS and ethers v6, no build step), live at
[ajo-aevum.vercel.app](https://ajo-aevum.vercel.app). It reads everything from the contract and the QDay explorer.

- **Wallets:** a browser wallet (it offers to add the Aevum testnet, chain id 44005), or test wallets kept in the
  page's local storage. Several test wallets can sit side by side, so one person can play every member and the agent.
  An empty wallet is told how to get tQDAY and tUSD8 from the QDay faucet.
- **Circles:** create (the same limits as the contract, checked before sending), join, start and see the drawn payout
  order.
- **Pay:** one button; if the contract may not yet take the contribution, it asks for exactly that allowance first
  (step 1 of 2). Late payments show the late fee before you pay.
- **Autopay:** pick an agent, a per-round cap (defaults to the contribution, so no late fees), a total cap and an end
  date. Revoke with one click.
- **Agent console:** when the connected wallet is someone's agent, it lists what it may collect and, before sending,
  says when the contract would refuse (late fee above the cap, total cap reached, expired, revoked, balance or
  allowance too low).
- **Payout:** enabled when everyone has paid or the grace period is over; otherwise it says when it opens.
- **Errors in plain language:** every custom error in `Ajo.sol` has a sentence, shown instead of a raw revert.
- **Activity:** every event for the circle, newest first, each linked to its transaction on the explorer.

Run it locally with any static server: `cd web && python3 -m http.server 8000`.

### Keeper agent: `keeper/keeper.mjs`

A small Node service (viem) that acts as an autopay agent. Every tick it reads each active circle and, for each
member whose mandate names it, decides whether a collection is allowed right now: mandate active, not expired,
member unpaid, amount within both caps, member balance and allowance big enough. It simulates before sending, caps
the gas price, logs the reason for every skip ("mandate revoked", "owes 0.6 > per-pull cap 0.5 (late fee not
authorised)"), and pays out rounds that are complete or past due plus grace.

```sh
cd keeper && npm install
KEEPER_KEY_FILE=~/.config/ajo-aevum/keeper.json node keeper.mjs            # run forever
node keeper.mjs --once --dry-run                                           # show decisions, send nothing
```

## Build, test, deploy

```sh
git clone --recursive https://github.com/G-ojies/ajo-aevum && cd ajo-aevum
forge test                       # 23 tests, including fuzzed payout order and money conservation
forge create src/Ajo.sol:Ajo --rpc-url https://rpc-test.qday.info --private-key $PK --broadcast
forge verify-contract <address> src/Ajo.sol:Ajo --chain-id 44005 \
  --verifier blockscout --verifier-url https://explorer-test.qday.info/api/
python3 demo/run_circle.py       # runs a whole circle on testnet with cast and writes demo/run-<date>.md
```

Environment: `PK` (deployer key, testnet only), `AJO` (contract address, defaults to the deployment above),
`KEEPER_KEY_FILE`, `RPC_URL`, `TICK_MS`, `MAX_GAS_PRICE_WEI`. Testnet tQDAY and tUSD8 come from the QDay faucet.

Compiler settings: solc 0.8.29, optimizer with via-IR, EVM version `paris`.

## Known limits

- **Payout order randomness.** `prevrandao` is always 0 on Aevum testnet today, so the seed's entropy comes from the
  previous block hash. A creator who times the `start` block could influence the order. The order is public before
  anyone pays, so members can leave a circle they do not like before contributing.
- **Members who stop paying after their turn.** The contract records every miss on chain, but it does not hold a
  deposit to cover them. A security deposit per member is the next step (the Tari version of Ajo does this).
- **The keeper is trusted only for timing.** It cannot take more than the mandate allows, but a stopped keeper means
  members pay by hand. Anyone can run one.

## Roadmap

1. Per-member deposit that covers a missed round.
2. Mandates signed off chain (EIP-712) so a member grants autopay without a separate transaction.
3. Smart-account session keys once Aevum's account abstraction is available, so the mandate lives in the member's
   wallet instead of the circle contract.
4. Push reminders before a round is due, and a share link that opens a circle straight to its Join button.

## License

MIT
