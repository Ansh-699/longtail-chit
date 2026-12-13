import { chromium } from "playwright";
import assert from "node:assert/strict";
// Speed Brain can decline speculative requests for pages marked no-store.
const refusedPrefetch = r => r.status() === 503 && r.headers()["cf-speculation-refused"] !== undefined
    && r.request().headers()["sec-purpose"] === "prefetch";
const origin = process.argv[2] || "http://127.0.0.1:8925";
const browser = await chromium.launch({channel:"chrome"});
const errors = [];
try {
    const page = await browser.newPage({viewport:{width:390,height:850}, serviceWorkers:"block"});
    page.setDefaultTimeout(60000);
    page.on("pageerror",e=>errors.push(e.message));
    page.on("console",m=>{ if(m.type()==="error")errors.push(m.text()) });
    page.on("response",r=>{if(r.status()>=400 && !refusedPrefetch(r))errors.push(r.url())});
    await page.route("**/*",r=>{
      if(new URL(r.request().url()).origin===origin) return r.continue();
      errors.push("Unexpected external URL: "+r.request().url());
      return r.abort();
    });
    const click=name=>page.getByRole("button",{name,exact:true}).click();
    const text=name=>page.getByText(name,{exact:true}).waitFor();
    const ratesUrl = origin + "/v1/units";
    const reading = page.waitForResponse(ratesUrl);
    await page.goto(origin, {waitUntil:"domcontentloaded"});
    const response = await reading;
    assert.equal(response.status(), 200, "The practice Worker needs a working CoinGecko Pro key.");
    assert.match(response.headers()["cache-control"], /no-store/);
    const data = await response.json();
    const age = Math.floor(Date.now() / 1000) - data.asOf;
    assert(age >= -30 && age < 300);
    assert.deepEqual(data.units.map(u => u.code), ["USD","INR","NGN","XAU-G","BTC"]);
    await text("Live rates");
    await page.getByRole("link", {name:"Data by CoinGecko API"}).waitFor();
    for (const {code, usdcPerUnit} of data.units) {
      assert(Number.isFinite(usdcPerUnit) && usdcPerUnit > 0);
      const places = code === "BTC" ? 8 : code === "XAU-G" ? 6 : 2;
      const label = code === "XAU-G" ? "g gold" : code;
      await page.getByRole("radio", {name:code === "XAU-G" ? "Gold" : code, exact:true}).click();
      for (const amount of [10, 50]) {
        const value = (amount / usdcPerUnit).toLocaleString("en-US", {minimumFractionDigits:places, maximumFractionDigits:places});
        await text(value + " " + label);
      }
    }
    assert.equal(await page.evaluate(()=>localStorage.getItem("chit.practice.currency")), "BTC");
    assert(!await page.evaluate(()=>JSON.stringify(localStorage).includes("usdcPerUnit")));
    assert.equal(new URL(page.url()).pathname, "/practice");
    const scene = page.locator("canvas");
    const motion = name => page.getByRole("button", {name, exact:true}).waitFor();
    await motion("Pause circle animation");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await motion("Play circle animation");
    await page.setViewportSize({width:1440,height:930});
    await page.waitForFunction(()=>document.querySelector("canvas").width>450);
    await page.evaluate(()=>document.fonts.ready);
    assert(await page.evaluate(()=>document.fonts.check("700 70px Outfit")));
    const frame = () => scene.evaluate(canvas=>canvas.toDataURL());
    await page.waitForFunction(()=>document.querySelector("canvas").getContext("2d").getImageData(300,230,1,1).data[3]>0);
    const resized = await scene.evaluate(canvas => new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve(canvas.getContext("2d").getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data[3]);
      });
      observer.observe(canvas);
      canvas.style.width = "90%";
    }));
    assert(resized > 0, "Canvas must render within the resize frame");
    await scene.evaluate(canvas => { canvas.style.width = "100%"; });
    await page.waitForFunction(()=>document.querySelector("canvas").width === document.querySelector("canvas").clientWidth);
    const still = await frame();
    await page.waitForTimeout(200);
    assert(still === await frame(), "Motion must stop with reduced motion enabled");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await motion("Pause circle animation");
    await page.waitForTimeout(250);
    assert(still !== await frame(), "The savings circle must animate");
    await click("Pause circle animation");
    await motion("Play circle animation");
    await page.setViewportSize({width:390,height:850});
    await click("Start practice");
    await motion("Play circle animation");
    await click("Play circle animation");
    await page.getByText(/^Take now ≈ .* BTC$/).waitFor();
    await click("Place practice bid");
    await text("Your bid is 10%");
    // Simulate a stale response once, then retry the real Worker with the bid intact.
    await page.route(ratesUrl, r => r.fulfill({json:{...data, asOf: Math.floor(Date.now()/1000) - 301}}));
    await page.reload({waitUntil:"domcontentloaded"});
    await text("Your bid is 10%");
    await text("Live rates unavailable. You can still practice with credits.");
    assert.equal(await page.getByText(/1 USDC ≈/).count(), 0);
    await page.unroute(ratesUrl);
    await click("Retry rates");
    await text("Live rates");
    await page.getByText(/^Take now ≈ .* BTC$/).waitFor();
    for(let n=1;n<=5;n++){
      await page.getByText("Round "+n+" of 5").waitFor();
      await click("Settle round now");
    }
    await text("Circle complete · your total");
    const winners=await page.getByText(/^[1-5]\. \w+ · \d+%$/).allTextContents();
    assert.equal(new Set(winners.map(x=>x.split(" ")[1])).size,5);
    const total = winners.reduce((amount, row) => {
      const [, winner,, rate] = row.split(" ");
      const discount = Number.parseInt(rate, 10) / 2;
      return amount + (winner === "You" ? 50 - discount : discount / 4);
    }, 0);
    const credits = amount => amount.toFixed(3).replace(/0$/, "");
    const report = `You paid 50.00 and received ${credits(total)} including dividends. Net change ${credits(total - 50)}.`;
    await text(report);
    await page.getByText(/^Received ≈ .* BTC · Net ≈ .* BTC$/).waitFor();
    assert.equal(await page.getByText(/^Payout ≈ .* BTC/).count(), 5);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.goto(origin+"/practice/", {waitUntil:"domcontentloaded"});
    await text("Circle complete · your total");
    await text(report);
    for (const path of ["/record","/settings","/create","/join"]) {
      await page.goto(origin+path, {waitUntil:"domcontentloaded"});
      await page.waitForFunction(()=>document.body.innerText.length>45);
      assert.doesNotMatch(await page.locator("body").innerText(),/unmatched route|something went wrong/i);
    }

    assert.equal((await page.request.get(origin+"/.env")).status(),404);
    assert.equal((await page.request.post(origin+"/")).status(),405);
    assert.deepEqual(errors,[]);
    console.log("PASS",origin,"five real rates, stale response, retry, conversions, motion, mobile practice, deep links, browser isolation");
} finally {
    if(errors.length) console.error(errors.slice(0,5));
    await browser.close();
}
