// Standalone check on an existing practice circle. A fresh circle runs the
// same checks automatically with devnet-e2e.mjs --sealing tee.
import { generateKeyPairSigner } from "@solana/kit";
import { accountBytes, banner, chit, chitOptions, circleOn, devnetOnly, rollupFor, rpcFor, signerFor, TEE_ENDPOINT, TEE_VALIDATOR } from "./lib.mjs";
import { provePrivateBid } from "./private-book.mjs";

const o = chitOptions({ circle: undefined, seat: "1" });
if (!o.send) {
  o.tee ??= TEE_ENDPOINT;
  if (!o.validatorAddress) o.validator = o.validatorAddress = TEE_VALIDATOR;
}
banner(o, "Chit: sealed book spike");
if (o.send && (!o.circle || !o.tee || !o.validatorAddress)) throw new Error("--send needs --circle <an active TEE practice circle>, --tee and --validator");
const seat = Number(o.seat);
if (!Number.isInteger(seat) || seat < 0 || seat >= chit.CONSTANTS.maxSeats) throw new Error("--seat must be 0 to 31");
const circle = o.circle ?? (await chit.circlePda(o.program, (await generateKeyPairSigner()).address, 1n));
const l1 = rpcFor(o.l1);
await devnetOnly(o, l1);
const member = await signerFor(o);
const bidder = await rollupFor(o, member);
const sealNonce = o.send ? (await circleOn(bidder, circle)).state.sealNonce : new Uint8Array(8).fill(1);
const refNonce = o.send ? chit.decodeSponsor((await accountBytes(bidder, await chit.sponsorPda(o.program))).data).refNonce : new Uint8Array(8).fill(1);
await provePrivateBid(o, { l1, bidder, member, circle, seat, sealNonce, refNonce, discountBps: 700 });
console.log(o.send ? "done" : "\nDry run complete: nothing was sent.");
