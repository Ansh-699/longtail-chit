/** Join: scan a circle's code, read its terms, check the Genesis Token, sign once. */
import type { Address } from "@solana/kit";
import { CONSTANTS, STATUS } from "chit-client";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
import { Text, View } from "react-native";

import { useApp, useCircle } from "../lib/app.tsx";
import { Attribution, Button, Status } from "../lib/parts.tsx";
import { chainConfig } from "../lib/platform.ts";
import { ui } from "../lib/theme.ts";
import { joinSteps, readRecord } from "../../core/chain.ts";
import { dueNow, money, parseJoinLink, recordSummary, unitOf, units } from "../../core/model.ts";

export default function Join() {
  // `chit://join?c=<circle>` opens this screen with the circle already known.
  const params = useLocalSearchParams<{ c?: string }>();
  const app = useApp();
  const router = useRouter();
  const [permission, requestPermission] = useCameraPermissions();
  const [circle, setCircle] = useState<Address | null>(params.c ? parseJoinLink(`chit://join?c=${params.c}`) : null);
  const [canJoin, setCanJoin] = useState<boolean | null>(null);
  const { view } = useCircle(circle);

  useEffect(() => {
    void (async () => {
      if (!app.wallet) return;
      setCanJoin(recordSummary(await readRecord(await app.rpcs(), chainConfig, app.wallet.address)).canJoin);
    })();
  }, [app.wallet]);

  if (!circle) {
    if (!permission?.granted)
      return (
        <View style={ui.screen}>
          <Text style={[ui.text, { marginBottom: 12 }]}>Chit needs the camera to scan a circle's code.</Text>
          <Button label="Allow camera" onPress={() => void requestPermission()} />
        </View>
      );
    return (
      <View style={{ flex: 1 }}>
        <CameraView style={{ flex: 1 }} barcodeScannerSettings={{ barcodeTypes: ["qr"] }} onBarcodeScanned={({ data }) => setCircle(parseJoinLink(data))} />
        <Text style={[ui.muted, { padding: 16, textAlign: "center" }]}>Point at a Chit code</Text>
      </View>
    );
  }
  if (!view)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>Looking the circle up…</Text>
      </View>
    );

  const c = view.circle;
  const unit = unitOf(c.unit);
  const { due } = dueNow(c, view.live, view.ref);
  const practice = (c.flags & CONSTANTS.circleFlags.practice) !== 0;
  const open = c.status === STATUS.forming && c.seats < c.seatsMax;
  const join = async () => {
    if (!app.wallet) return;
    const session = await app.sessionFor();
    // The stake, the first round's contribution and the one-tap key, in one signature.
    const steps = await joinSteps(chainConfig, { wallet: app.wallet.address, circle, mint: c.mint, deposit: due ?? 0n, openSession: session.open });
    if (await app.act(steps)) {
      await app.remember(circle);
      router.replace(`/circle/${circle}` as never);
    }
  };

  return (
    <View style={ui.screen}>
      <Status />
      <View style={ui.card}>
        <Text style={ui.title}>
          {units(c.contributionUnits)} {unit.code} a round
        </Text>
        <Text style={[ui.text, { marginTop: 8 }]}>
          {c.seats} of {c.seatsMax} seats taken · {c.seatsMax} rounds
        </Text>
        <Text style={ui.text}>About {due === null ? "?" : money(due)} USDC a round today</Text>
        <Text style={ui.text}>Stake: {money(c.stake)} USDC, returned at the end</Text>
        <Text style={ui.text}>Late fee: {(c.lateBps / 100).toFixed(1)}% · Largest discount: {(c.maxDiscountBps / 100).toFixed(0)}%</Text>
        <Text style={[ui.muted, { marginTop: 8 }]}>If you cannot pay before you have won, you win that round at the largest discount and the payout covers your remaining rounds. If you stop paying after winning, it goes on your record.</Text>
        <Attribution />
      </View>
      {!open && <Text style={ui.error}>This circle is not taking members.</Text>}
      {!practice && canJoin === false && (
        <View style={ui.card}>
          <Text style={ui.text}>Verify your Seeker on the Record tab first: real circles admit one verified person per seat.</Text>
        </View>
      )}
      <Button label={due === null ? "Join" : `Join and pay ${money(c.stake + due)} USDC`} disabled={!open || !app.wallet || (!practice && canJoin !== true)} onPress={() => void join()} />
    </View>
  );
}
