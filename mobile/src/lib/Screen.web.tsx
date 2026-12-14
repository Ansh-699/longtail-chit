/**
 * `Screen` on the web: a plain ScrollView. A browser moves a focused field
 * into view by itself, so the keyboard library is not loaded there.
 */
import React from 'react'
import { ScrollView, type ScrollViewProps } from 'react-native'

import { ui } from './theme.ts'

export type ScreenRef = React.ComponentRef<typeof ScrollView>

export function Screen({ ref, ...props }: ScrollViewProps & { ref?: React.Ref<ScreenRef> }) {
  return (
    <ScrollView
      ref={ref}
      keyboardShouldPersistTaps="handled"
      style={ui.screen}
      contentContainerStyle={ui.content}
      {...props}
    />
  )
}
