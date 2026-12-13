import { generateKeyPair, getAddressFromPublicKey, signBytes } from "@solana/kit";
import { expect, it } from "vitest";
import { encodePlan, planMessage, verifyPlan, weeklyBudget, PLAN_LIFETIME } from "../plan.ts";
import { DEFAULT } from "../practice.ts";

it("authenticates the organizer, all circle terms and the review deadline without sending money", async () => {
  const key = await generateKeyPair();
  const owner = await getAddressFromPublicKey(key.publicKey);
  const issued = 1797160000;
  const proposal = { owner, setup: DEFAULT, issued };
  const bytes = await signBytes(key.privateKey, planMessage(proposal));
  const code = encodePlan(proposal, new Uint8Array(bytes));
  expect(await verifyPlan(code, issued + 60)).toEqual(proposal);
  const impostor = await getAddressFromPublicKey((await generateKeyPair()).publicKey);
  for (const bad of [code + ".x", code.replace(owner, impostor), code.replace("5-10", "3-10"),
    code.replace("10-AUCTION", "25-AUCTION"), code.replace("AUCTION", "DRAW"),
    code.replace(String(issued), String(issued + 1)), code.slice(0, -1), "chit1.bad"]) {
    await expect(verifyPlan(bad, issued)).rejects.toThrow();
  }
  await expect(verifyPlan(code, issued + PLAN_LIFETIME)).rejects.toThrow();
  await expect(verifyPlan(code, issued - 31)).rejects.toThrow();
});

it("checks the household budget in the selected currency", () => {
  const rate = { slot: 1, code: "INR", name: "Indian rupee", usdcPerUnit: 0.012 };
  expect(weeklyBudget("750", rate)).toBe(9);
  for (const bad of ["", "0", "-15", "1e5", "1.2.3", "0.000000001"]) expect(weeklyBudget(bad, rate)).toBeNull();
});
