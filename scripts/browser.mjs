// Run the actual Expo web demo at phone width, using a fresh browser context.
// With SITE set, use an existing demo. Otherwise start the local fixture server.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "playwright";

const site = process.env.SITE || "http://127.0.0.1:8799";
let server, browser;
try {
  if (!process.env.SITE) {
    if (!existsSync("mobile/dist/web/index.html")) {
      execFileSync("pnpm", ["exec", "expo", "export", "--platform", "web", "--max-workers", "2", "--output-dir", "dist/web"], {
        cwd: "mobile", env: { ...process.env, CHIT_DEMO: "1" }, stdio: "inherit",
      });
    }
    server = spawn(process.execPath, ["mobile/demo/serve.mjs", "8799"], { stdio: ["ignore", "pipe", "inherit"] });
    const ready = await Promise.race([once(server.stdout, "data"), once(server, "exit").then(() => null)]);
    assert(ready, "Could not start the demo. If it is already running, use SITE=http://127.0.0.1:8799 pnpm test:browser");
  }
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome" });
  const page = await browser.newPage({ viewport: { width: 390, height: 840 } });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const press = (name) => page.getByRole("button", { name, exact: true }).click();
  const radio = (name) => page.getByRole("radio", {name,exact:true}).click();
  const shot = async (name) => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name + " overflows");
    if (process.env.CHIT_SCREENSHOTS === "1") await page.screenshot({ path: "docs/screenshots/" + name + ".png" });
  };
  await page.route("**/*",route=>{
    if(new URL(route.request().url()).origin === new URL(site).origin) return route.continue();
    errors.push("External browser request");
    return route.abort();
  });
  await page.goto(site);
  await page.getByText("View circle", {exact:true}).waitFor();
  await page.getByText("About 100.00 USDC").waitFor();
  await page.getByText("covers 2 rounds").waitFor();
  await shot("circles");
  const fixture = JSON.parse(readFileSync("clients/chit/fixtures/chit.json","utf8"));
  await page.goto(site+"/circle/"+fixture.pdas.circle+"?bidding");
  await page.getByText("Bid for the pot").waitFor();
  await page.getByText(/You receive 135.00 USDC/).waitFor();
  await shot("circle-bidding");
  const bidSlider = page.getByRole("slider",{name:"Discount"});
  await bidSlider.press("ArrowRight");
  assert.equal(await bidSlider.getAttribute("aria-valuetext"),"10.1%");
  await radio("Activity");
  await page.getByText("12% off").waitFor();
  await page.goto(site+"/record");
  await page.getByText("100% on time").waitFor();
  await page.getByText("Sample record", { exact: true }).waitFor();
  assert.equal(await page.getByText(/Verified Seeker|eligible to join real circles/).count(), 0);
  await shot("record");
  await page.goto(site+"/settings");
  await page.getByText("Open practice").waitFor();
  assert.equal(await page.getByText("Sign out").count(),0);
  await page.goto(site);
  await page.getByText("Try a practice circle with bots").click();
  if (process.env.CHIT_SCREENSHOTS === "1") {
    await page.setViewportSize({width:1440,height:1030});
    await page.getByRole("button",{name:"Pause circle animation"}).waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(500);
    await shot("practice-home");
    await page.setViewportSize({width:390,height:840});
  }
  await press("Start practice");
  const practice = page.getByRole("slider",{name:"Practice discount"});
  await practice.press("ArrowUp");
  assert.equal(await practice.getAttribute("aria-valuetext"), "11%");
  await practice.press("ArrowLeft");
  assert.equal(await practice.getAttribute("aria-valuetext"), "10%");
  await press("Place practice bid");
  const bid = page.getByText("Your bid is 10%", { exact: true });
  await bid.waitFor();
  await page.reload();
  await bid.waitFor();
  await shot("practice");
  for (let round = 1; round <= 5; round++) {
    await page.getByText(`Round ${round} of 5`).waitFor();
    await press("Settle round now");
  }
  await page.getByText("Circle complete · your total").waitFor();
  const winners = await page.getByText(/^[1-5]\. \w+ · \d+%$/).allTextContents();
  assert.equal(winners.length, 5);
  assert.deepEqual(winners.map((row) => row.split(" ")[1]).sort(), ["Dev", "Kai", "Mira", "Nia", "You"]);
  // A 50-credit pot yields 0.5 credit per percentage point, shared
  // by the four other members. Each result is an exact multiple of 1/8.
  const total = winners.reduce((sum, row) => {
    const [, winner, , percent] = row.split(" ");
    const discount = Number.parseInt(percent, 10) / 2;
    return sum + (winner === "You" ? 50 - discount : discount / 4);
  }, 0);
  const credits = amount => amount.toFixed(3).replace(/0$/, "");
  await page.getByText(`You paid 50.00 and received ${credits(total)} including dividends. Net change ${credits(total - 50)}.`, { exact: true }).waitFor();
  await radio("Members");
  assert.equal(await page.getByText(/^Won round [1-5]$/).count(),5);
  await radio("Rounds");
  await press("Practice again");
  await page.getByText("Round 1 of 5").waitFor();
  await page.getByRole("button", { name: "Place practice bid" }).waitFor();
  assert.equal(await page.getByText("Round history").count(), 0);
  await press("Change practice settings");
  await press("Keep playing");
  await press("Change practice settings");
  await press("Discard and configure");
  await page.getByText("Set up your circle").waitFor();
  const five = page.getByRole("radio", {name:"5 members", checked:true});
  await five.press("ArrowRight");
  const three = page.getByRole("radio", {name:"3 members", checked:true});
  assert(await three.evaluate(node=>node === document.activeElement));
  await radio("25");
  await radio("Random draw");
  await page.getByText("CHIT-3-25-DRAW",{exact:true}).waitFor();
  await page.getByText("Set up your circle").evaluate(el => el.scrollIntoView({block:'start'}));
  await shot("setup");
  await page.setViewportSize({width: 320, height: 740});
  await page.goto(site+"/join");
  const invite = page.getByRole("textbox", { name: "Practice code" });
  await invite.fill("CHIT-2-15-INVALID");
  await press("Apply code");
  await page.getByText("Check the practice code and try again.").waitFor();
  await invite.fill("CHIT-3-25-DRAW");
  await press("Apply code");
  await page.getByText("Circle settings updated.").waitFor();
  await press("Start practice");
  await page.getByText("75.00 pot", {exact:true}).waitFor();
  assert.equal(await page.getByText("Place practice bid").count(),0);
  await shot("draw");
  for(let n=1;n<=3;n++){
    await page.getByText("Round "+n+" of 3 ·").waitFor();
    await press("Settle round now");
  }
  await page.getByText("You paid 75.00 and received 75.00 including dividends. Net change 0.00.").waitFor();
  await page.setViewportSize({width:1280,height:900});
  await page.reload();
  await page.getByText("Circle complete · your total").waitFor();
  assert.equal(await page.getByText(/^[1-3]\. \w+ · 0%$/).count(),3);
  await shot("draw-complete");
  await press("New settings");
  await page.getByText("Start practice").waitFor();
  await page.waitForFunction(() => !localStorage.getItem("chit.practice.v1"));
  await page.reload();
  await page.getByRole("button",{name:"Start practice"}).waitFor();
  assert.equal(await page.getByText("Circle complete · your total").count(),0);
  assert.deepEqual(errors, []);
  console.log("Chit passed at 320, 390 and 1280px. Read-only circle, activity, record, auction, replay, shared setup, draw, reload and totals verified.");
} finally {
  server?.kill();
  await browser?.close();
}
