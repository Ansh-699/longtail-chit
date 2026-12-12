// The TEE privacy rehearsal runs inside a practice auction. A transport or
// authentication failure must never be mistaken for a private account.
import { generateKeyPairSigner } from "@solana/kit";
import { addressBytes } from "rollup-kit-web";
import { accountBytes, check, chit, circleOn, rollupFor, send } from "./lib.mjs";

// The hosted TEE filters the permission account as well as the book.
// Chit's place_bid still checks its address, owner and private flag on chain.
export function checkPermission(o, book, bidder, outsider) {
  if (o.send && bidder === null && outsider === null) {
    console.log("SKIP  TEE filtered the permission record. Its member count cannot be inspected.");
    return;
  }
  check(o, "both sessions see a valid private permission if visible",
    [bidder, outsider].every((p) => p?.owner === chit.PERMISSION_PROGRAM_ID &&
      p.data.length === 68 && p.data[34] === 1 &&
      addressBytes(book).every((b, i) => p.data[2 + i] === b)));
}

export async function provePrivateBid(o, { l1, bidder, member, circle, seat, sealNonce, refNonce, discountBps }) {
  const outsider = await generateKeyPairSigner();
  const guest = await rollupFor(o, outsider);
  const book = await chit.bidsPda(o.program, circle, sealNonce);
  const permission = await chit.permissionPda(book);
  const sessions = [["outsider", guest], ["bidder", bidder]];
  const reads = o.send ? await Promise.all(sessions.map(([, rpc]) => accountBytes(rpc, permission))) : [];
  checkPermission(o, book, ...reads);
  async function assertPrivate(when) {
    for (const [who, rpc] of sessions) {
      const visible = o.send ? await circleOn(rpc, circle) : null;
      check(o, `${who} reads the public circle ${when}`, visible?.owner === o.program &&
        visible.state.sealNonce.every((b, i) => b === sealNonce[i]));
      if (when === "before bidding" && who === "bidder") {
        const state = visible?.state;
        check(o, "the signer owns a seat in an open TEE practice auction",
          state?.status === chit.STATUS.active && state.sealing === chit.SEALING.tee &&
          state.mode === chit.MODE.auction && (state.flags & chit.CONSTANTS.circleFlags.practice) !== 0 &&
          state.phase === chit.PHASE.open && state.seat[seat]?.member === member.address);
      }
      check(o, `${who} cannot read the sealed book ${when}`, o.send && await accountBytes(rpc, book) === null);
    }
  }
  await assertPrivate("before bidding");
  const actor = { signer: member.address, owner: member.address };
  const bid = await send(o, bidder, `sealed bid by seat ${seat}`, [await chit.placeBidPlain(o.program, { actor, circle, sealNonce, seat, discountBps }, o.validatorAddress ?? member.address)], member);
  await assertPrivate("after bidding");
  const tx = o.send ? await guest.getTransaction(bid.signature, {
    encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0,
  }).send() : null;
  check(o, "the outsider cannot read the bid instructions",
    tx === null || (Array.isArray(tx?.transaction?.message?.instructions) && tx.transaction.message.instructions.length === 0));
  await send(o, guest, "permissionless tick by an outsider", [await chit.tick(o.program, { circle, sealNonce, refNonce }, o.validatorAddress ?? member.address)], outsider);
  const base = o.send ? await accountBytes(l1, await chit.bookPda(o.program, circle)) : null;
  check(o, "the rollup book and its permission are absent from Solana",
    o.send && await accountBytes(l1, book) === null && await accountBytes(l1, permission) === null);
  check(o, "the base layer book is empty",
    base?.owner === o.program && base.data.length === chit.LAYOUTS.Book.size &&
    base.data[chit.LAYOUTS.Book.fields.count] === 0 && base.data.slice(chit.LAYOUTS.Book.fields.entries).every((b) => b === 0));
}
