import { address, getBase58Decoder, getBase58Encoder, getPublicKeyFromAddress, signatureBytes, verifySignature, type Address } from "@solana/kit";
import { parsePracticeCode, practiceCode, type Setup } from "./practice.ts";
import type { UnitPrice } from "./worker.ts";

const DAY = 86400;
export const PLAN_LIFETIME = 7 * DAY;
type Proposal = { owner: Address; setup: Setup; issued: number };

export function planMessage({ owner, setup, issued }: Proposal) {
  return new TextEncoder().encode([
    "Chit | chit.ansht.in | savings proposal v1",
    "Organizer: " + owner,
    setup.seats + " people, " + setup.seats + " weekly rounds, " + setup.mode + ".",
    "Per person: " + setup.credits + " USDC each week, " + setup.credits * setup.seats + " USDC total.",
    "Review by " + new Date((issued + PLAN_LIFETIME) * 1000).toISOString() + ".",
    "This proposal never authorizes a transfer or a wallet login.",
  ].join("\n"));
}

export function encodePlan(plan: Proposal, signature: Uint8Array) {
  return ["chit1", plan.owner, practiceCode(plan.setup), plan.issued, getBase58Decoder().decode(signature)].join(".");
}

export async function verifyPlan(text: string, now: number) {
  if (text.length > 240) throw new Error("Invalid proposal");
  const [version, key, code, time, sig, ...other] = text.trim().split(".");
  const setup = code && parsePracticeCode(code);
  if (version !== "chit1" || !setup || other.length || !/^\d{10}$/.test(time) || !sig || sig.length > 88) throw new Error("Invalid proposal");
  const plan = { owner: address(key), setup, issued: Number(time) };
  if (now < plan.issued - 30 || now >= plan.issued + PLAN_LIFETIME) throw new Error("Proposal outside review window");
  const bytes = signatureBytes(getBase58Encoder().encode(sig));
  if (encodePlan(plan, new Uint8Array(bytes)) !== text.trim() ||
      !(await verifySignature(await getPublicKeyFromAddress(plan.owner), bytes, planMessage(plan)))) {
    throw new Error("Signature mismatch");
  }
  return plan;
}

// Rates are transient. Only proposed USDC terms go into the signed message.
export function weeklyBudget(input: string, rate: UnitPrice) {
  if (!/^\d{1,10}(?:\.\d{1,8})?$/.test(input) || Number(input) <= 0) return null;
  const value = Number(input) * rate.usdcPerUnit;
  return Number.isFinite(value) && value >= 0 ? value : null;
}
