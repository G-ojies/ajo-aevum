#!/usr/bin/env python3
"""Run one real Ajo circle on Aevum testnet with cast, and log every transaction.

Members: ada (the deployer), bisi, chidi. Agent: keeper. Keys are testnet-only and live in ~/.config/ajo-aevum/.
Round 0: keeper collects ada + bisi under their mandates, chidi pays by hand, payout at once.
Round 1: keeper collects ada + bisi, chidi misses; payout after due + grace records the miss.
Round 2: bisi revokes her mandate; the keeper's collect for bisi is refused on chain; bisi pays by hand,
         keeper collects ada, chidi pays late (with the late fee); payout; the circle is done.
Writes demo/run-<date>.md with every transaction hash and explorer link.
"""
import json, os, subprocess, sys, time, datetime

RPC = 'https://rpc-test.qday.info'
EXP = 'https://explorer-test.qday.info'
AJO = os.environ.get('AJO', '0x50d52B0f0c2ae3Aca0Fe20F745C2D2d0A538C5DA')
USD = '0x456569838f1d43009A91ebA4263147Afd7233483'   # tUSD8, 6 decimals (sent by the QDay faucet bot)
CAST = os.path.expanduser('~/.foundry/bin/cast')
KEYS = os.path.expanduser('~/.config/ajo-aevum')
C, FEE, ROUND, GRACE = 500_000, 100_000, 120, 60    # 0.5 tUSD8 a round, 0.1 late fee, 2 min rounds, 1 min grace
log = []

def key(name):
    p = f'{KEYS}/{name}.json'
    if not os.path.exists(p):
        out = subprocess.check_output([CAST, 'wallet', 'new', '--json']).decode()
        open(p, 'w').write(out); os.chmod(p, 0o600)
    d = json.load(open(p)); d = d[0] if isinstance(d, list) else d
    return d['address'], d['private_key']

W = {n: key(n) for n in ['deployer', 'bisi', 'chidi', 'keeper']}
W['ada'] = W.pop('deployer')
addr = {n: w[0] for n, w in W.items()}

def note(s):
    print(s, flush=True); log.append(s)

def send(who, to, sig, *args, expect_fail=False, value=None):
    cmd = [CAST, 'send', to, *([sig] if sig else []), *map(str, args), '--rpc-url', RPC, '--private-key', W[who][1], '--json']
    if value: cmd += ['--value', value]
    if expect_fail:  # force a real on-chain transaction so the refusal is visible on the explorer
        cmd += ['--gas-limit', '300000']
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        if expect_fail:
            note(f'- {who} `{sig.split("(")[0]}` refused before sending: {r.stderr.strip().splitlines()[-1][:160]}')
            return None
        sys.exit(f'FAILED {who} {sig} {args}\n{r.stderr[-800:]}')
    j = json.loads(r.stdout); h = j['transactionHash']; ok = j['status'] in ('0x1', 1, '1')
    tag = 'ok' if ok else 'REVERTED on chain'
    what = sig.split("(")[0] if sig else f'send {value} tQDAY to {to[:10]}…'
    note(f'- {who} `{what}`{" " + " ".join(map(str, args[:1])) if args else ""}: {tag}, [{h[:10]}…]({EXP}/tx/{h})')
    if ok == expect_fail: sys.exit(f'unexpected status for {who} {sig}: {tag}')
    return j

def call(sig, *args, to=AJO):
    return subprocess.check_output([CAST, 'call', to, sig, *map(str, args), '--rpc-url', RPC]).decode().strip()

def wait_until(ts, why):
    now = int(time.time())
    if ts > now:
        note(f'- waiting {ts - now} s ({why})'); time.sleep(ts - now + 3)

note(f'# Ajo on Aevum testnet: run of {datetime.datetime.utcnow():%Y-%m-%d %H:%M} UTC\n')
note(f'Contract [{AJO}]({EXP}/address/{AJO}), token tUSD8 [{USD}]({EXP}/token/{USD}).')
note('Wallets: ' + ', '.join(f'{n} `{a}`' for n, a in addr.items()) + '\n')

note('## Setup: gas and tUSD8 for the members, allowances to the Ajo contract')
for n in ['bisi', 'chidi', 'keeper']:
    if int(call('balanceOf(address)(uint256)', addr[n], to=USD).split()[0]) == 0 and n != 'keeper':
        send('ada', USD, 'transfer(address,uint256)', addr[n], 1_500_000)
    bal = int(subprocess.check_output([CAST, 'balance', addr[n], '--rpc-url', RPC]).decode())
    if bal < 10**17:
        send('ada', addr[n], '', value='0.15ether')
for n in ['ada', 'bisi', 'chidi']:
    send(n, USD, 'approve(address,uint256)', AJO, 10_000_000)

note('\n## Circle: create, join, start')
cid = int(call('circleCount()(uint256)').split()[0])
send('ada', AJO, 'createCircle(string,address,uint96,uint96,uint32,uint32,uint8)', '"Oja Oba traders"', USD, C, FEE, ROUND, GRACE, 3)
send('bisi', AJO, 'join(uint256)', cid)
send('chidi', AJO, 'join(uint256)', cid)
send('ada', AJO, 'start(uint256)', cid)
members = call('getMembers(uint256)(address[],uint8[],uint8[])', cid)
note(f'Circle id {cid}. Members, payout order, misses:\n```\n{members}\n```')

note('\n## Mandates: ada and bisi let the keeper collect 0.5 tUSD8 a round, 1.5 in total, for one day')
exp = int(time.time()) + 86400
for n in ['ada', 'bisi']:
    send(n, AJO, 'grantMandate(uint256,address,uint96,uint96,uint64)', cid, addr['keeper'], C, 3 * C, exp)

note('\n## Round 0: keeper collects ada and bisi, chidi pays by hand, payout at once')
send('keeper', AJO, 'collect(uint256,address)', cid, addr['ada'])
send('keeper', AJO, 'collect(uint256,address)', cid, addr['bisi'])
send('chidi', AJO, 'contribute(uint256)', cid)
send('keeper', AJO, 'payout(uint256)', cid)

note('\n## Round 1: keeper collects ada and bisi; chidi misses; payout after due + grace')
send('keeper', AJO, 'collect(uint256,address)', cid, addr['ada'])
send('keeper', AJO, 'collect(uint256,address)', cid, addr['bisi'])
send('keeper', AJO, 'payout(uint256)', cid, expect_fail=True)   # too early: RoundNotReady
due = int(call('roundDue(uint256)(uint256)', cid).split()[0])
wait_until(due + GRACE + 1, 'round 1 due time plus grace')
send('keeper', AJO, 'payout(uint256)', cid)

note('\n## Round 2: bisi revokes; the keeper is refused; bisi pays by hand; chidi pays late')
send('bisi', AJO, 'revokeMandate(uint256)', cid)
send('keeper', AJO, 'collect(uint256,address)', cid, addr['bisi'], expect_fail=True)   # NoMandate
send('bisi', AJO, 'contribute(uint256)', cid)
send('keeper', AJO, 'collect(uint256,address)', cid, addr['ada'])
due = int(call('roundDue(uint256)(uint256)', cid).split()[0])
wait_until(due + 1, 'round 2 due time, so chidi pays late')
note(f'chidi owes now: `{call("owed(uint256,address)(uint256,bool)", cid, addr["chidi"])}` (contribution + late fee, late)')
send('chidi', AJO, 'contribute(uint256)', cid)
send('keeper', AJO, 'payout(uint256)', cid)

note('\n## Final state')
note(f'```\ngetCircle: {call("getCircle(uint256)(address,address,uint256,uint256,uint256,uint256,uint256,uint8,uint256,uint16,uint256,uint256,uint256,string)", cid)}\n'
     f'getMembers: {call("getMembers(uint256)(address[],uint8[],uint8[])", cid)}\n```')
for n in ['ada', 'bisi', 'chidi', 'keeper']:
    note(f'- {n} tUSD8: {int(call("balanceOf(address)(uint256)", addr[n], to=USD).split()[0]) / 1e6}')
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), f'run-{datetime.date.today()}.md')
open(out, 'w').write('\n'.join(log) + '\n'); print('saved', out)
