import { Tabs } from 'expo-router'
import React from 'react'
import { Platform } from 'react-native'
import Svg, { Circle, Path } from 'react-native-svg'
import { color } from '../../lib/theme.ts'

function Icon({ name, tint }: { name: string; tint: string }) {
  return (
    <Svg
      width={22}
      height={22}
      viewBox="0 0 24 24"
      fill="none"
      stroke={tint}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {name === 'index' ? (
        <>
          <Circle cx={9} cy={9} r={6} />
          <Circle cx={15} cy={15} r={6} />
        </>
      ) : name === 'record' ? (
        <Path d="M6 3h12a1 1 0 0 1 1 1v17l-3-2-4 2-4-2-3 2V4a1 1 0 0 1 1-1ZM9 8h6M9 13h4" />
      ) : (
        <>
          <Path d="M4 7h5m6 0h5M4 17h10m6 0h0" />
          <Circle cx={12} cy={7} r={3} />
          <Circle cx={17} cy={17} r={3} />
        </>
      )}
    </Svg>
  )
}

export default function TabLayout() {
  return (
    <Tabs
      screenOptions={({ route }) => ({
        tabBarIcon: ({ color: tint }) => (
          <Icon name={route.name} tint={typeof tint === 'string' ? tint : color.muted} />
        ),
        tabBarInactiveTintColor: color.muted,
        tabBarActiveTintColor: color.accent,
        tabBarStyle: {
          ...(Platform.OS === 'web' && { paddingBottom: 6, height: 60 }),
          borderTopColor: color.line,
          backgroundColor: color.card,
        },
        tabBarLabelStyle: { fontWeight: '600' },
        headerStyle: { backgroundColor: color.paper },
        headerShadowVisible: false,
        headerTitleStyle: { color: color.ink, fontWeight: '700' },
      })}
    >
      <Tabs.Screen name="index" options={{ title: 'Circles', headerTitle: 'Chit' }} />
      <Tabs.Screen name="record" options={{ title: 'Record' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  )
}
