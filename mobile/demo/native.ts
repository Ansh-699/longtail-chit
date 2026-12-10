/**
 * The web demo's stand-ins for the native-only modules the app imports:
 * Mobile Wallet Adapter and expo-notifications. Nothing here works; the
 * demo only renders screens.
 */
export const transact = async () => {
  throw new Error("The web demo has no wallet.");
};
export const addNotificationResponseReceivedListener = () => ({ remove() {} });
export const getPermissionsAsync = async () => ({ granted: false });
export const requestPermissionsAsync = async () => ({ granted: false });
export const getDevicePushTokenAsync = async () => ({ data: "" });
