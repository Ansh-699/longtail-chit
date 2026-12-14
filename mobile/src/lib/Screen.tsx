/**
 * A scrolling screen whose focused field stays above the keyboard. Android
 * apps draw edge to edge, so the window does not shrink for the keyboard:
 * react-native-keyboard-controller scrolls the focused field into view
 * instead, 24 points clear of the keys. `Screen.web.tsx` is the same screen
 * on a plain ScrollView. Import it without an extension (`./Screen`), so that Metro can pick the web file.
 */
import React from 'react'
import type { ScrollViewProps } from 'react-native'
import { KeyboardAwareScrollView, type KeyboardAwareScrollViewRef } from 'react-native-keyboard-controller'

import { ui } from './theme.ts'

export type ScreenRef = KeyboardAwareScrollViewRef

export function Screen({ ref, ...props }: ScrollViewProps & { ref?: React.Ref<ScreenRef> }) {
  return (
    <KeyboardAwareScrollView
      ref={ref}
      bottomOffset={24}
      keyboardShouldPersistTaps="handled"
      style={ui.screen}
      contentContainerStyle={ui.content}
      {...props}
    />
  )
}
