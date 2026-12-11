#!/usr/bin/env python3
"""One-line mutations of the chit program, each a dropped check or a flipped
condition in a money or permission path. Each is applied to a copy of the
repository under target/mutation; the program is rebuilt and the suites
run. A mutation that no test notices is printed as SURVIVED.

    python3 scripts/mutate.py            # all of them, about 35 minutes
    python3 scripts/mutate.py 36 41      # only these

Needs the delegation program binary at target/deploy/dlp.so (see README).
On 9 Dec 2026: 67 of 67 made a test fail. On 11 Dec 2026 (round 4): 14 and 50,
brought up to date with the code, and 67 to 69, new for the rollup's book of
bids: 5 of 5. Round 5 (11 Dec): 14, 21 and 69 brought up to date, 70 to 87
new (the nonces, the crank's cancel, the unwind, the commit reserve): 21 of
21. Round 5's review: 85 brought up to date, 88 new (the unwind's shares
by what each seat paid in): 2 of 2."""
import os, re, shutil, subprocess, sys, json

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COPY = REPO + "/target/mutation"
KIT = os.path.abspath(REPO + "/../rollup-kit")
# The copy's package sits at another path than the repo's (programs/chit-mut)
# and builds its .so in a target directory of its own. With one shared
# target directory, two packages of the same name at the same
# workspace-relative path are handed each other's artifacts.
ENV = dict(os.environ, CARGO_INCREMENTAL="0", SBF_OUT_DIR=COPY + "/target/deploy",
           PATH=os.path.expanduser("~/.local/share/solana/install/active_release/bin") + ":" + os.environ["PATH"])

M = [
 ("custody.rs", "    if receipt.wallet != wallet.address().to_bytes() {\n        return Err(Error::Unauthorized.into());\n    }\n    member_seat(circle, receipt)?;", "    member_seat(circle, receipt)?;", "deposit: anyone raises a receipt"),
 ("custody.rs", "if *wallet_token.address() != canonical {", "if false {", "pay: any destination"),
 ("custody.rs", "let amount = owed(circle, receipt, k).saturating_sub(receipt.paid[k]);", "let amount = owed(circle, receipt, k);", "pay: pays twice"),
 ("custody.rs", "    if seat.bal[k] < amount {\n        return Err(Error::InsufficientFunds.into());\n    }\n    seat.bal[k] -= amount;\n    seat.withdrawn", "    seat.bal[k] = seat.bal[k].saturating_sub(amount);\n    seat.withdrawn", "withdraw: more than the balance"),
 ("custody.rs", "|| *token_program.address() != pinocchio_token::ID", "|| false", "check_vault: any token program"),
 ("custody.rs", "(true, 0, STATUS_CLOSED) => seat.guarantee,", "(true, 0, _) => seat.guarantee,", "owed: guarantor paid while running"),
 ("custody.rs", "        seat.credited[k] = seat.credited[k].max(receipt.deposited[k]);\n", "", "credit: credits twice"),
 ("custody.rs", "receipt.kind != RECEIPT_MEMBER || seat.status == SEAT_VACANT || seat.member != receipt.wallet", "receipt.kind != RECEIPT_MEMBER || seat.status == SEAT_VACANT", "member_seat: another wallet's receipt"),
 ("custody.rs", "if (0..TOKENS).any(|k| owed(circle, receipt, k) > receipt.paid[k]) {", "if false {", "close_receipt: while owed"),
 ("custody.rs", "if circle.status > STATUS_ACTIVE {", "if false {", "deposit: into a closed circle"),
 ("custody.rs", "if *vault.address() != vault_address(circle, circle_address, k, program_id)?\n        || ", "if ", "check_vault: any vault"),
 ("custody.rs", "    let uncredited = if circle.status == STATUS_CLOSED {", "    let uncredited = if true {", "owed: uncredited paid while running"),
 ("round.rs", "let discount_bps = if last { 0 } else { discount_bps };", "let discount_bps = discount_bps;", "settle: discount in the last round"),
 ("round.rs", "(false, true) => parts.payout,", "(false, true) => share_of(parts.payout, holdback_bps),", "settle: forced payout not held"),
 ("round.rs", "    if now < closes_at(circle) {\n        return Ok(());\n    }\n    // The crank's form settles only", "    // The crank's form settles only", "tick: settles early"),
 ("round.rs", "PHASE_SETTLED if now < opens_at(circle) => return Ok(()),", "PHASE_SETTLED if false => return Ok(()),", "tick: opens early"),
 ("round.rs", "    if amount > max_amount {\n        return Err(Error::InvalidAmount.into());\n    }\n", "", "pay_due: above the maximum"),
 ("round.rs", "    if seat.paid_round == round {\n        return Err(Error::NothingOwed.into());\n    }\n", "", "pay_due: pays twice"),
 ("round.rs", "            || seat.paid_round != circle.round\n", "", "best_bid: unpaid seat's bid counts"),
 ("round.rs", "            || seat.won != 0\n            || seat.paid_round", "            || seat.paid_round", "best_bid: a winner's bid counts"),
 ("round.rs", "(bid == discount && entry.at < at)", "(bid == discount && entry.at > at)", "best_bid: later bid wins a tie"),
 ("round.rs", "    let done = circle.phase == PHASE_DONE;", "    let done = true;", "finish: before the last round"),
 ("round.rs", "    if !on_time {\n        seat.late = seat.late.saturating_add(1);\n        return Ok(());\n    }", "    if !on_time {\n        seat.late = seat.late.saturating_add(1);\n    }", "mark_paid: a late payer gets a release"),
 ("round.rs", "            || entry.value > u64::from(circle.max_discount_bps)\n", "", "best_bid: bid over the cap counts"),
 ("round.rs", "        } else if seat.won != 0 {\n            seat.status = SEAT_DEFAULTED;\n        } else if forced.is_none() {", "        } else if forced.is_none() {", "settle: a winner who cannot pay is forced again"),
 ("round.rs", "    let on_time = now <= circle.round_open_at.saturating_add(circle.on_time);", "    let on_time = true;", "pay_due: never late"),
 ("round.rs", "    pot[0] += take(&mut seat.stake, &mut need);\n    pot[0] += take(&mut seat.held[0], &mut need);", "    pot[0] += take(&mut seat.held[0], &mut need);\n    pot[0] += take(&mut seat.stake, &mut need);", "cover: held before stake"),
 ("sealed.rs", "        if now >= reveals_at(circle) {\n            return Err(Error::RoundNotOpen.into());\n        }\n", "", "place_bid: commit in the reveal window"),
 ("sealed.rs", "if commitment(discount_bps, &salt, seat) != entry.commit {", "if false {", "reveal: any value"),
 ("sealed.rs", "    if now < reveals_at(circle) {\n        return Err(Error::TooEarly.into());\n    }\n", "", "reveal: early"),
 ("sealed.rs", "    if state.paid_round != circle.round {\n        return Err(Error::DueNotPaid.into());\n    }\n", "", "bidder: unpaid seat bids"),
 ("sealed.rs", "    if state.won != 0 {\n        return Err(Error::AlreadyWon.into());\n    }\n", "", "bidder: a winner bids"),
 ("sealed.rs", "        if discount_bps > circle.max_discount_bps {\n            return Err(Error::BidTooHigh.into());\n        }\n        // In a rollup", "        // In a rollup", "place_bid: plain bid over the cap"),
 ("sealed.rs", "        && data[34] == 1\n", "", "is_sealed: a public permission"),
 ("sealed.rs", "        && *permission.address() == permission_address(book)\n", "", "is_sealed: any address"),
 ("sealed.rs", "    permission.owned_by(&acl::PERMISSION_PROGRAM_ID)\n        && data.len() >= 35", "    data.len() >= 35", "is_sealed: any owner"),
 ("sealed.rs", "        ACTION_BID,", "        crate::session::ACTION_PAY,", "bidder: a pay-only session bids"),
 ("sealed.rs", "    if discount_bps > circle.max_discount_bps {\n        return Err(Error::BidTooHigh.into());\n    }\n    entry.value", "    entry.value", "reveal: over the cap"),
 ("sealed.rs", "        && data[2..34] == *book.as_ref()\n", "", "is_sealed: another account's permission"),
 ("circle.rs", "    if circle.seat_of(&key).is_some() {\n        return Err(Error::NotEligible.into());\n    }\n    // The first free seat", "    // The first free seat", "join: twice"),
 ("circle.rs", "        if record.defaults != 0 {\n            return Err(Error::HasDefault);\n        }\n", "", "join: with a default"),
 ("circle.rs", "        if record.sgt_mint == [0; 32] {\n            return Err(Error::SgtRequired);\n        }\n", "", "join: without a genesis token"),
 ("circle.rs", "if !vrf_signer.is_signer() || *vrf_signer.address() != VRF_CALLBACK_SIGNER {", "if !vrf_signer.is_signer() {", "on_draw: any signer"),
 ("circle.rs", "if !vrf_signer.is_signer() || *vrf_signer.address() != VRF_CALLBACK_SIGNER {", "if *vrf_signer.address() != VRF_CALLBACK_SIGNER {", "on_draw: unsigned"),
 ("circle.rs", "    if circle.seats >= MIN_SEATS {\n        return Err(Error::NotEligible.into());\n    }\n    circle.status = STATUS_CANCELLED;", "    circle.status = STATUS_CANCELLED;", "cancel: a circle that can start"),
 ("circle.rs", "if !organiser.is_signer() || organiser.address().to_bytes() != circle.organiser {", "if !organiser.is_signer() {", "close_circle: anyone"),
 ("circle.rs", "if !circle.practice() && circle.seat.iter().any(pending) {", "if false {", "close_circle: records pending"),
 ("circle.rs", "    if receipt.wallet != wallet.address().to_bytes() {\n        return Err(Error::Unauthorized.into());\n    }\n    let index = custody::member_seat(circle, receipt)?;\n    for", "    let index = custody::member_seat(circle, receipt)?;\n    for", "leave: someone else's seat"),
 ("circle.rs", "if circle.seat_of(&key).is_some() || (taken != [0; 32] && taken != key) {", "if false {", "guarantee: a member or a second guarantor"),
 ("circle.rs", "(!practice && mint_key != config.usdc_mint)", "false", "create_circle: any mint"),
 ("circle.rs", "    if circle.status != STATUS_DRAWN {\n        return Err(Error::NotEligible.into());\n    }\n    circle.status = STATUS_ACTIVE;", "    circle.status = STATUS_ACTIVE;", "activate: before the draw"),
 ("circle.rs", "if !full && !(now > circle.fill_deadline && circle.seats >= MIN_SEATS) {", "if false {", "ready: any time"),
 ("circle.rs", "    if now()? <= circle.fill_deadline {\n        return Err(Error::TooEarly.into());\n    }\n", "", "cancel: before the deadline"),
 ("circle.rs", "    let index = circle.seat[..circle.seats_max as usize]\n        .iter()\n        .position(|seat| seat.status == SEAT_VACANT)\n        .ok_or(Error::CircleFull)?;\n    let tier", "    let index = circle.seat[..]\n        .iter()\n        .position(|seat| seat.status == SEAT_VACANT)\n        .ok_or(Error::CircleFull)?;\n    let tier", "join: past the last seat"),
 ("circle.rs", "    circle.guaranteed -= seat.guarantee;\n", "", "leave: guarantee stays counted"),
 ("circle.rs", "        STATUS_CANCELLED => {}\n        STATUS_CLOSED => {", "        STATUS_CANCELLED | STATUS_ACTIVE => {}\n        STATUS_CLOSED => {", "close_circle: a running circle"),
 ("config.rs", "if !admin.is_signer() || admin.address().to_bytes() != state.admin {", "if !admin.is_signer() {", "set_config: anyone"),
 ("config.rs", "    if pause & !(PAUSE_CIRCLES | PAUSE_DEPOSITS | PAUSE_PAYOUTS) != 0 {\n        return Err(Error::InvalidInstruction.into());\n    }\n", "", "set_config: unknown pause bits"),
 ("record.rs", "if !attester.is_signer() || attester.address().to_bytes() != config.attester {", "if !attester.is_signer() {", "attest: anyone"),
 ("record.rs", "    if seat.flags & SEAT_RECORDED != 0 {\n        return Err(Error::NothingOwed.into());\n    }\n", "", "record: twice"),
 ("record.rs", "    if circle.practice() {\n        return Err(Error::NotEligible.into());\n    }\n", "", "record: a practice circle"),
 ("record.rs", "    if circle.status != STATUS_CLOSED {\n        return Err(Error::NotClosed.into());\n    }\n", "", "record: before the close"),
 ("reference.rs", "    if !reporter.is_signer() || reporter.address().to_bytes() != config.reporter {\n        return Err(Error::Unauthorized.into());\n    }\n    if slot >= REF_SLOTS", "    if !reporter.is_signer() {\n        return Err(Error::Unauthorized.into());\n    }\n    if slot >= REF_SLOTS", "post_ref: anyone"),
 ("reference.rs", "    if !slot.px.is_fresh(now, MAX_REF_AGE) {\n        return Err(Error::StaleRef);\n    }\n", "", "unit_value: stale"),
 ("reference.rs", "if slot.flags & REF_REFUSE != 0 || !slot.px.is_fresh(now, MAX_REF_AGE) {", "if !slot.px.is_fresh(now, MAX_REF_AGE) {", "alt_value: a refused token"),
 ("custody.rs", "        ACTION_WITHDRAW,", "        crate::session::ACTION_PAY,", "withdraw: a pay-only session"),
 ("round.rs", "        ACTION_PAY,\n    )?;", "        crate::session::ACTION_BID,\n    )?;", "pay_due: a bid-only session"),
 # Round 4: the book of bids is the rollup's ephemeral account.
 ("sealed.rs", "    if *book_view.address() != book_address {\n        return Err(KitError::InvalidAccount.into());\n    }\n    let bb", "    let bb", "seal: any account as the rollup's book"),
 ("sealed.rs", "    book.round = circle.round;\n", "", "seal: a book made again takes no bids that round"),
 ("sealed.rs", "        program_id,\n        rollup,\n    )?;\n    let now = now()?;\n    if book.round != circle.round {\n        return Err(Error::RoundNotOpen.into());\n    }\n    let entry", "        program_id,\n        false,\n    )?;\n    let now = now()?;\n    if book.round != circle.round {\n        return Err(Error::RoundNotOpen.into());\n    }\n    let entry", "place_bid: the mainnet book in a rollup"),
 # Round 5: the accounts `seal` makes at a nonce.
 ("sealed.rs", "        if all_there(program_id, circle, address, sealed)? {", "        if false {", "seal: made again while all there"),
 ("sealed.rs", "        || *permission.address() != permission_address(&book_address)\n", "", "all_there: any account as the permission"),
 ("sealed.rs", "    circle.seal_nonce = nonce;\n    Ok(())\n}", "    Ok(())\n}", "seal: the circle forgets the nonce"),
 ("sealed.rs", "        if circle.seal_nonce != [0; 8] {\n            return Err(KitError::AlreadyInitialized.into());\n        }\n", "", "seal: twice in local mode"),
 ("reference.rs", "        if current.owned_by(program_id) {\n            return Err(KitError::AlreadyInitialized.into());\n        }\n", "", "init_ref: a second Ref while one is there"),
 ("reference.rs", "        if *current.address() != address {\n            return Err(KitError::InvalidAccount.into());\n        }\n", "", "init_ref: any account as the current Ref"),
 ("reference.rs", "    sponsor.ref_nonce = nonce;\n", "", "init_ref: the sponsor forgets the nonce"),
 ("round.rs", "        if current.owned_by(&crank::HYDRA_EPHEMERAL_PROGRAM_ID) {\n            return Err(KitError::AlreadyInitialized.into());\n        }\n", "", "schedule: a second crank while one runs"),
 ("round.rs", "    circle.crank_nonce = nonce;\n    Ok(())\n}", "    Ok(())\n}", "schedule: the circle forgets the nonce"),
 ("round.rs", "        circle_view.address().to_bytes(),\n        every as u64", "        [0; 32],\n        every as u64", "schedule: a crank nobody can cancel"),
 ("round.rs", "            if crank_view.owned_by(&crank::HYDRA_EPHEMERAL_PROGRAM_ID) {", "            if false {", "finish: the crank left running"),
 ("round.rs", "            if *crank_view.address() != crank::crank_address(circle_view.address(), &seed) {", "            if false {", "finish: any account as the crank"),
 # Round 5: the way out of a circle that stalled.
 ("round.rs", "    if !done && now()? < stalled_at(circle) {", "    if false {", "finish: unwinds before the stall"),
 ("round.rs", "    due.saturating_add(circle.period.max(MIN_STALL))", "    due.saturating_add(circle.period)", "stalled_at: no day's floor"),
 ("round.rs", "                    pool += u128::from(core::mem::take(&mut seat.held[k]));\n", "", "unwind: a winner keeps its held payout"),
 ("round.rs", "            add(&mut circle.seat[first].bal[k], pool - given)?;\n", "", "unwind: what does not divide is lost"),
 ("record.rs", "    } else if !unwound {", "    } else {", "record: an unwound circle counts as finished"),
 ("round.rs", "        if circle_view.lamports() < floor {", "        if false {", "tick: the crank settles a circle that cannot pay the commit"),
 # Review of round 5: the unwind shares by what each seat paid in.
 ("round.rs", "            u128::from(seat.paid_total)\n        }", "            1\n        }", "unwind: equal shares whatever each paid"),
]

def sh(cmd, **kw):
    return subprocess.run(cmd, shell=True, env=ENV, capture_output=True, text=True, **kw)

def setup():
    shutil.rmtree(COPY, ignore_errors=True)
    os.makedirs(COPY + "/target/deploy")
    shutil.copytree(REPO + "/programs/chit", COPY + "/programs/chit-mut")
    os.makedirs(COPY + "/clients/chit")
    shutil.copytree(REPO + "/clients/chit/fixtures", COPY + "/clients/chit/fixtures")
    shutil.copy(REPO + "/Cargo.lock", COPY + "/Cargo.lock")
    if os.path.exists(REPO + "/target/deploy/dlp.so"):
        shutil.copy(REPO + "/target/deploy/dlp.so", COPY + "/target/deploy/dlp.so")
    top = re.sub(r"members = \[[^\]]*\]", 'members = ["programs/chit-mut"]', open(REPO + "/Cargo.toml").read())
    open(COPY + "/Cargo.toml", "w").write(top)
    p = COPY + "/programs/chit-mut/Cargo.toml"
    s = open(p).read().replace("../../../rollup-kit", KIT)
    open(p, "w").write(s)

def run(skip_property=True):
    # Its own target directory: the built chit.so has one name in a target
    # directory, so sharing one with the repo would hand each the other's.
    b = sh(f"CARGO_TARGET_DIR={COPY}/sbf-target cargo build-sbf --manifest-path {COPY}/programs/chit-mut/Cargo.toml --features bpf-entrypoint --sbf-out-dir {COPY}/target/deploy")
    if b.returncode != 0:
        return "BUILD FAILED", b.stderr[-600:]
    skip = "-- --skip the_vaults_cover_every_claim" if skip_property else ""
    t = sh(f"cargo test --manifest-path {COPY}/programs/chit-mut/Cargo.toml --features runtime-tests --no-fail-fast {skip}")
    out = t.stdout + t.stderr
    failed = [l.split()[1] for l in out.splitlines() if l.startswith("test ") and l.rstrip().endswith("FAILED")]
    if "could not compile" in out:
        return "TEST BUILD FAILED", out[-600:]
    return ("killed" if failed else "SURVIVED"), failed

def main():
    setup()
    base, detail = run(skip_property=True)
    print("baseline:", base, detail, flush=True)
    assert base == "SURVIVED", "the unmutated copy must pass"
    results = []
    only = sys.argv[1:]
    for i, (file, old, new, what) in enumerate(M):
        if only and str(i) not in only:
            continue
        path = f"{COPY}/programs/chit-mut/src/{file}"
        src = open(path).read()
        if src.count(old) < 1:
            print(f"{i:02} NOT FOUND   {file}: {what}", flush=True)
            results.append((i, "NOT FOUND", what)); continue
        open(path, "w").write(src.replace(old, new, 1))
        try:
            verdict, detail = run(skip_property=True)
            if verdict == "SURVIVED":
                verdict, detail = run(skip_property=False)
                if verdict == "killed":
                    detail = ["(only the property test) "] + detail
        finally:
            open(path, "w").write(src)
        shown = detail if verdict != "killed" else f"{len(detail)} tests, e.g. {detail[:3]}"
        print(f"{i:02} {verdict:10} {file}: {what} -> {shown}", flush=True)
        results.append((i, verdict, what))
    killed = sum(1 for r in results if r[1] == "killed")
    print(f"\n{killed} of {len(results)} mutations made a test fail", flush=True)
    for r in results:
        if r[1] != "killed":
            print("  NOT KILLED:", r, flush=True)

main()
