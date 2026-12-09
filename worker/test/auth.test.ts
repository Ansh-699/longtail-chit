import { describe, expect, it } from "vitest";

import { checkNonce, isService, issueNonce, NONCE_SECONDS, pushMessage, sameText, sgtMessage, signedBy } from "../src/auth.ts";
import { NOW, SECRET, wallet } from "./helpers.ts";

describe("nonces", () => {
  it("are good for the wallet they were issued to, for five minutes", async () => {
    const nonce = await issueNonce(SECRET, "walletA", NOW);
    expect(await checkNonce(SECRET, "walletA", nonce, NOW)).toBe(true);
    expect(await checkNonce(SECRET, "walletA", nonce, NOW + NONCE_SECONDS)).toBe(true);
    expect(await checkNonce(SECRET, "walletA", nonce, NOW + NONCE_SECONDS + 1)).toBe(false);
    expect(await checkNonce(SECRET, "walletB", nonce, NOW)).toBe(false);
    expect(await checkNonce("another secret", "walletA", nonce, NOW)).toBe(false);
  });

  it("cannot be forged, postdated or malformed", async () => {
    const nonce = await issueNonce(SECRET, "walletA", NOW);
    const [stamp, tag] = nonce.split(".");
    const flipped = tag.slice(0, -1) + (tag.endsWith("0") ? "1" : "0");
    expect(await checkNonce(SECRET, "walletA", `${stamp}.${flipped}`, NOW)).toBe(false);
    // The same tag under a later timestamp.
    expect(await checkNonce(SECRET, "walletA", `${NOW + 100}.${tag}`, NOW + 100)).toBe(false);
    // Issued in the future.
    expect(await checkNonce(SECRET, "walletA", await issueNonce(SECRET, "walletA", NOW + 10), NOW)).toBe(false);
    for (const bad of ["", "abc", `${NOW}`, `${NOW}.`, `1.5.${tag}`, `x.${tag}`]) expect(await checkNonce(SECRET, "walletA", bad, NOW), bad).toBe(false);
  });
});

describe("signatures", () => {
  it("pass only for the signer and the exact message", async () => {
    const [alice, bob] = [await wallet(), await wallet()];
    const message = sgtMessage(alice.address, "nonce-1");
    const signature = await alice.sign(message);
    expect(await signedBy(alice.address, message, signature)).toBe(true);
    expect(await signedBy(bob.address, message, signature)).toBe(false);
    expect(await signedBy(alice.address, sgtMessage(alice.address, "nonce-2"), signature)).toBe(false);
    expect(await signedBy(alice.address, message, await bob.sign(message))).toBe(false);
  });

  it("refuse garbage without throwing", async () => {
    const alice = await wallet();
    expect(await signedBy(alice.address, "m", "not base58 0OIl")).toBe(false);
    expect(await signedBy(alice.address, "m", "abc")).toBe(false);
    expect(await signedBy("not an address", "m", await alice.sign("m"))).toBe(false);
    expect(await signedBy("", "m", "")).toBe(false);
  });

  it("bind the device and the wallet into what a session key signs", () => {
    expect(pushMessage("W", "N", "D")).toBe("Chit: push to this device\nwallet: W\nnonce: N\ndevice: D");
    expect(pushMessage("W", "N", "D")).not.toBe(pushMessage("W", "N", "E"));
    expect(sgtMessage("W", "N")).toContain("wallet: W\nnonce: N");
  });
});

describe("the service token", () => {
  const request = (header?: string) => new Request("https://x/", { headers: header === undefined ? {} : { authorization: header } });

  it("is the only thing that makes a request the service's", () => {
    expect(isService(request(`Bearer ${SECRET}`), SECRET)).toBe(true);
    expect(isService(request(`Bearer ${SECRET}x`), SECRET)).toBe(false);
    expect(isService(request(`Bearer ${SECRET.slice(0, -1)}`), SECRET)).toBe(false);
    expect(isService(request(SECRET), SECRET)).toBe(false);
    expect(isService(request(), SECRET)).toBe(false);
  });

  it("refuses everyone while no token is configured", () => {
    expect(isService(request("Bearer "), undefined)).toBe(false);
    expect(isService(request("Bearer "), "")).toBe(false);
    expect(isService(request("Bearer undefined"), undefined)).toBe(false);
  });

  it("compares whole strings", () => {
    expect(sameText("abc", "abc")).toBe(true);
    expect(sameText("abc", "abd")).toBe(false);
    expect(sameText("abc", "abcabc")).toBe(false);
    expect(sameText("", "")).toBe(true);
    expect(sameText("a", "")).toBe(false);
  });
});
