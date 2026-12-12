/**
 * The web demo's stand-ins for the native-only modules the app imports:
 * expo-notifications and react-native-quick-crypto (the browser has its
 * own WebCrypto). Nothing here works; the demo only renders screens.
 */
export const install = () => {}
export const addNotificationResponseReceivedListener = () => ({ remove() {} })
export const getPermissionsAsync = async () => ({ granted: false })
export const requestPermissionsAsync = async () => ({ granted: false })
export const getDevicePushTokenAsync = async () => ({ data: '' })

export const registerWidgetTaskHandler = () => {}
export const requestPinWidget = async () => false
export const requestWidgetUpdate = async () => {}
export const getWidgetInfo = async () => []
export const FlexWidget = () => null
export const TextWidget = () => null
