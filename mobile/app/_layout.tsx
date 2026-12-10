import { PrivyProvider } from "@privy-io/expo";
import { Stack, useRouter } from "expo-router";
import * as Notifications from "expo-notifications";
import React, { useEffect } from "react";

import { AppProvider } from "../lib/app.tsx";
import { extra } from "../lib/platform.ts";
import { routeFor } from "../core/push.ts";

export default function Root() {
  const router = useRouter();
  // A tapped push message opens the circle it is about.
  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const route = routeFor(response.notification.request.content.data);
      if (route) router.push(route as never);
    });
    return () => subscription.remove();
  }, [router]);
  return (
    <PrivyProvider appId={extra.privyAppId} clientId={extra.privyClientId}>
      <AppProvider>
        <Stack>
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="circle/[id]" options={{ title: "Circle" }} />
          <Stack.Screen name="create" options={{ title: "New circle" }} />
          <Stack.Screen name="join" options={{ title: "Join a circle" }} />
          <Stack.Screen name="practice" options={{ title: "Practice" }} />
        </Stack>
      </AppProvider>
    </PrivyProvider>
  );
}
