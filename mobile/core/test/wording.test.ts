// What a person reads, checked on the app's source: the planner is not the
// tutorial, so it says nothing of practice codes, bots or credits, and the
// tutorial does not call a commit-and-reveal bid private.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
/** The words, wherever they stand, except the terms' own field: `setup.credits` and `credits:`. */
const TUTORIAL_WORDS = /practice code|\bbots?\b|(?<!\.)\bcredits\b(?!:)/i;

it("keeps the tutorial's practice codes, bots and credits out of the planner", () => {
  const plan = source("src/app/plan.tsx");
  // The planner draws its own terms card: the tutorial's carries the practice code.
  expect(plan).not.toContain("PracticeCircle");
  expect(plan).toContain("USDC per person each week");
  for (const path of ["src/app/plan.tsx", "src/lib/WalletPlan.tsx", "src/lib/PracticeRates.tsx"]) expect(source(path), path).not.toMatch(TUTORIAL_WORDS);
  // The same pattern does find them where they belong.
  expect(source("src/lib/PracticeCircle.tsx")).toMatch(TUTORIAL_WORDS);
});

it("says a tutorial bid is sealed until the reveal, never that it is private", () => {
  const tutorial = source("src/lib/PracticeCircle.tsx") + source("src/app/tutorial.tsx");
  expect(tutorial).toContain("Bid sealed until the reveal");
  expect(tutorial).not.toMatch(/\bprivate\b/i);
});

it("offers hosting a table only where the switch for circles the service does not host is on, and the devnet build has it off", () => {
  // The app has no step that pays a hosted table's bots, so the organiser could not close the circle (README, "Not verified").
  expect(JSON.parse(source("app.json")).expo.extra.features.seekerCircles).toBe(false);
  expect(source("src/app/(tabs)/index.tsx")).toMatch(/wallet && extra\.features\.seekerCircles && \(\s*<Button quiet label="Host your own table"/);
  expect(source("src/app/practice.tsx")).toMatch(/if \(!extra\.features\.seekerCircles\)\s+return \(/);
});
