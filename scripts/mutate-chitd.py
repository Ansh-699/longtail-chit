#!/usr/bin/env python3
"""One-line mutations of chitd's round-2 rules (top-ups, the pool side of
the other token, unit prices, configuration, attribution), applied in
place one at a time: the file is mutated, `cargo test -p chitd` runs, and
`git checkout` restores it. Run it on a clean tree. A mutation no test
notices prints SURVIVED.

    python3 scripts/mutate-chitd.py          # all twelve, a few minutes
    python3 scripts/mutate-chitd.py 0 5      # only these

On 10 Dec 2026: 12 of 12 made a test fail."""
import subprocess, os, sys
REPO=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env=dict(os.environ, CARGO_INCREMENTAL="0")
M=[
 ("services/chitd/src/scheduler.rs","(balance < rent_exempt(len).saturating_add(policy.below))","(balance <= rent_exempt(len).saturating_add(policy.below))","top_up: at the floor"),
 ("services/chitd/src/scheduler.rs","        && view.delegated\n","","fee_payer: not delegated"),
 ("services/chitd/src/scheduler.rs",".is_some_and(|circle| circle.status == STATUS_ACTIVE);",".is_some();","fee_payer: closed circle"),
 ("services/chitd/src/scheduler.rs",".is_some_and(|need| keeper_balance >= need)",".is_some_and(|need| keeper_balance + KEEPER_RESERVE >= need)","affordable: reserve ignored"),
 ("services/chitd/src/scheduler.rs","(len as u64 + 128) * 3_480 * 2","(len as u64) * 3_480 * 2","rent_exempt: no overhead"),
 ("services/chitd/src/reporter.rs","            pool.quote_price_usd,\n            pool.quote_liquidity_usd,\n            pool.base_liquidity_usd,","            pool.base_price_usd,\n            pool.quote_liquidity_usd,\n            pool.base_liquidity_usd,","sides: quote token priced as base"),
 ("services/chitd/src/reporter.rs",".is_none_or(|other| other < MIN_QUOTE_LIQUIDITY_USD)",".is_some_and(|other| other < MIN_QUOTE_LIQUIDITY_USD)","thin: a pool without the token passes"),
 ("services/chitd/src/reporter.rs","info.and_then(TokenInfo::can_freeze) != Some(false)","info.and_then(TokenInfo::can_freeze) == Some(true)","refused: unknown freeze accepted"),
 ("services/chitd/src/reporter.rs","            .ok_or_else(|| anyhow!(\"simple/price has no {id}.last_updated_at\"))?;","            .unwrap_or(u64::MAX);","units: no update time accepted"),
 ("services/chitd/src/config.rs","below: sol(\"TOPUP_BELOW_SOL\", default.below)?,","below: default.below,","config: TOPUP_BELOW_SOL ignored"),
 ("services/chitd/src/config.rs",".filter(|sol| sol.is_finite() && *sol >= 0.0 && *sol < 1_000.0)",".filter(|sol| sol.is_finite())","config: negative SOL accepted"),
 ("services/chitd/src/status.rs","\"Data by CoinGecko API\", \"url\"","\"Powered by CoinGecko\", \"url\"","status: old attribution"),
]
sel=[int(a) for a in sys.argv[1:]] or range(len(M))
for i in sel:
    f,old,new,name=M[i]
    p=os.path.join(REPO,f); s=open(p).read()
    if s.count(old)!=1: print(f"{i} {name}: TARGET NOT FOUND ({s.count(old)})"); continue
    open(p,'w').write(s.replace(old,new))
    r=subprocess.run(["cargo","test","-p","chitd","--quiet"],cwd=REPO,env=env,capture_output=True,text=True)
    subprocess.run(["git","checkout","--",f],cwd=REPO)
    out=r.stdout+r.stderr
    status="caught" if r.returncode!=0 else "SURVIVED"
    if "error[" in out and "could not compile" in out: status="compile error"
    print(f"{i} {name}: {status}", flush=True)
