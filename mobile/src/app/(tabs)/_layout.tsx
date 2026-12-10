import { Tabs } from "expo-router";
import React from "react";

import { color } from "../../lib/theme.ts";

export default function TabLayout() {
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: color.accent, headerTitleStyle: { color: color.ink } }}>
      <Tabs.Screen name="index" options={{ title: "Circles" }} />
      <Tabs.Screen name="record" options={{ title: "Record" }} />
      <Tabs.Screen name="settings" options={{ title: "Settings" }} />
    </Tabs>
  );
}
