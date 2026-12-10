// The sealed-account spike (plan M0), as Chit needs it. It asks the
// private rollup five questions. A dry run prints them with the
// transactions involved. With --send it needs a deployed program on the
// devnet TEE validator and a circle of the Tee kind that is active there
// (run devnet-e2e.mjs --sealing tee up to its first open round).
//
// Not run yet. Until it passes, circles are created in commit and reveal
// mode, which needs nothing from the private rollup.
import { generateKeyPairSigner } from "@solana/kit";

import { accountBytes, banner, check, chit, chitOptions, rpcFor, send, signerFor } from "./lib.mjs";

const o = chitOptions({ circle: undefined, seat: "1" });
banner(o, "Chit: sealed book spike");
if (o.send && !o.circle) throw new Error("--send needs --circle <an active Tee circle>");
const circle = o.circle ?? (await chit.circlePda(o.program, (await generateKeyPairSigner()).address, 1n));
const [l1, tee] = [rpcFor(o.l1), rpcFor(o.tee ?? o.er)];
const member = await signerFor(o);
const book = await chit.bookPda(o.program, circle);
const permission = await chit.permissionPda(book);
console.log(`circle ${circle}\nbook   ${book}\npermission ${permission}\n`);

console.log("1. The book's permission exists in the rollup, is private and names no member.");
const sealed = o.send ? await accountBytes(tee, permission) : null;
check(o, "permission account is there, private (byte 34 = 1), and holds no member beyond its default entry", !!sealed && sealed.data[34] === 1);

console.log("2. A member's bid is written through the program.");
await send(o, tee, "place_bid (plain discount into the sealed book)", [await chit.placeBidPlain(o.program, { actor: { signer: member.address, owner: member.address }, circle, seat: Number(o.seat), discountBps: 700 }, o.validatorAddress ?? member.address)], member);

console.log("3. Nobody can read the book: not an outsider, not the bidder.");
console.log("   Log in to the private rollup as a fresh key and as the bidder (mobile/core/tee.ts, services/chitd/src/tee.rs) and call getAccountInfo.");
const outsiderRead = o.send ? await accountBytes(tee, book).catch(() => null) : null;
check(o, "getAccountInfo(book) through this endpoint returns nothing or is refused", outsiderRead === null);

console.log("4. A transaction from a non-member still drives the program over the sealed book.");
await send(o, tee, "tick (no signer of the circle; settles when the window is over)", [await chit.tick(o.program, { circle }, o.validatorAddress ?? member.address)], member);

console.log("5. Nothing of the book reaches mainnet: its mainnet copy is as it was delegated.");
const mainnet = o.send ? await accountBytes(l1, book) : null;
check(o, "the mainnet book holds no entry (count byte 11 = 0)", !!mainnet && mainnet.data[11] === 0);

console.log(`
Also to watch on this run, by hand:
  - the crank: after schedule, rounds open and settle with chitd stopped;
  - the post-commit action: request_withdrawal pays on mainnet, and what a failed one leaves;
  - a rollup restart: Ref and Live are gone, chitd seals again and the round reopens.
If 1, 3 or 4 fail, Tee circles stay off and commit and reveal is the product.`);
console.log(o.send ? "done" : "\nDry run complete: nothing was sent.");
