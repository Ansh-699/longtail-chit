/** Record: the wallet's repayment history across circles. */
import type { Record_ } from "chit-client";
import React, { useEffect, useState } from "react";
import { Text, View } from "react-native";

import { useApp } from "../../lib/app.tsx";
import { Button, Status } from "../../lib/parts.tsx";
import { chainConfig } from "../../lib/platform.ts";
import { color, ui } from "../../lib/theme.ts";
import { readRecord } from "../../../core/chain.ts";
import { recordSummary } from "../../../core/model.ts";

export default function RecordTab() {
  const { wallet, rpcs, worker, signText } = useApp();
  const [record, setRecord] = useState<Record_ | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = async () => wallet && setRecord(await readRecord(await rpcs(), chainConfig, wallet.address));
  useEffect(() => void load(), [wallet]);
  if (!wallet)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>Connect your wallet to see your record.</Text>
      </View>
    );
  const summary = recordSummary(record);
  const verify = async () => {
    setNote(null);
    try {
      await worker.verifySeeker(wallet.address, signText);
      setNote("Verified. You can join circles now.");
      await load();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Verification failed.");
    }
  };
  return (
    <View style={ui.screen}>
      <Status />
      <View style={ui.card}>
        <Text style={ui.title}>{summary.onTimeShare === null ? "No rounds yet" : `${Math.round(summary.onTimeShare * 100)}% on time`}</Text>
        {summary.lines.map((line) => (
          <Text key={line} style={[ui.text, { marginTop: 6 }]}>
            {line}
          </Text>
        ))}
      </View>
      {!summary.verified && (
        <View style={ui.card}>
          <Text style={ui.text}>Real circles admit wallets with a verified Seeker Genesis Token: one person, one seat.</Text>
          <View style={{ height: 10 }} />
          <Button label="Verify my Seeker" onPress={() => void verify()} />
        </View>
      )}
      {note && <Text style={{ color: note.startsWith("Verified") ? color.accent : color.bad }}>{note}</Text>}
    </View>
  );
}
