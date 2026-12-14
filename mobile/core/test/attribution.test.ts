// CoinGecko's terms, checked on the app's source: every screen or widget
// that shows a price, or an amount worked out from one, renders the linked
// credit; one that shows on-chain pool or token data credits GeckoTerminal
// too. A screen added without it, or a price added to a screen that has
// none, fails here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ATTRIBUTION } from "../model.ts";

const mobile = fileURLToPath(new URL("../../", import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(join(mobile, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(mobile, path)).isDirectory() ? files(path) : name.endsWith(".tsx") ? [path] : [];
  });
const source = (path: string) => readFileSync(join(mobile, path), "utf8");

/** What only a screen that shows CoinGecko-derived numbers uses. */
const PRICES = /\b(dueNow|dueText|usdcPerUnit|bidPanel|balanceOf|circleCard)\b|\bmoney\(|\.units\(\)/;
/** On-chain pool and token data, from the Worker's token check. */
const ONCHAIN = /\.token\(/;
/** Screens that show no price at all. */
const NO_PRICES = ["src/app/_layout.tsx", "src/app/(tabs)/_layout.tsx", "src/app/(tabs)/record.tsx"];
/** Screens whose only prices are on a shared panel that carries the credit itself. */
const PANELS: Record<string, string> = { "src/app/plan.tsx": "<PracticeRates ", "src/app/tutorial.tsx": "<PracticeCircle " };

describe("attribution", () => {
  it("names CoinGecko and GeckoTerminal as their terms ask, with links", () => {
    expect(ATTRIBUTION.coingecko).toEqual({ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" });
    expect(ATTRIBUTION.geckoterminal).toEqual({ text: "On-chain data provided by GeckoTerminal", url: "https://www.geckoterminal.com" });
    // The component shows the text and opens the link.
    const parts = source("src/lib/parts.tsx");
    expect(parts).toMatch(/ATTRIBUTION\.coingecko, ATTRIBUTION\.geckoterminal/);
    expect(parts).toContain("Linking.openURL(url)");
  });

  it("is on every screen that shows a price", () => {
    const screens = files("src/app");
    expect(screens.length).toBeGreaterThanOrEqual(9);
    for (const path of screens) {
      const text = source(path);
      if (NO_PRICES.includes(path)) {
        expect(text, `${path} is listed as showing no prices`).not.toMatch(PRICES);
        continue;
      }
      if (PANELS[path]) {
        expect(text, `${path} is listed as showing prices only on a shared panel`).not.toMatch(PRICES);
        expect(text, `${path} no longer renders its panel`).toContain(PANELS[path]);
        continue;
      }
      expect(text, `${path} shows prices without <Attribution />`).toMatch(/<Attribution\b/);
      if (ONCHAIN.test(text)) expect(text, `${path} shows on-chain data without GeckoTerminal`).toMatch(/<Attribution onchain/);
    }
  });

  it("credits CoinGecko on the shared rates panel and on the planner's budget check", () => {
    expect(source("src/lib/PracticeCircle.tsx")).toContain("<PracticeRates ");
    expect(source("src/lib/PracticeRates.tsx")).toContain("<Attribution />");
    expect(source("src/lib/WalletPlan.tsx")).toContain("<Attribution />");
  });

  it("is on the home screen widget, which shows the next contribution", () => {
    const widget = source("src/widgets/NextDue.tsx");
    expect(widget).toContain("text={ATTRIBUTION.coingecko.text}");
    expect(widget).toMatch(/clickAction="OPEN_URI"\s+clickActionData=\{\{ uri: ATTRIBUTION\.coingecko\.url \}\}/);
  });
});
