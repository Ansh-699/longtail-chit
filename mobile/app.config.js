// EAS supplies the Firebase file as a path. Offline practice needs no Firebase.
const { existsSync } = require('node:fs')
module.exports = ({ config }) => {
  if (process.env.CHIT_PRACTICE_APK === '1') {
    config.name = 'Chit Practice'
    config.slug = config.scheme = 'chit-practice'
    config.android.package = 'in.ansht.chit.practice'
    config.android.permissions = []
    config.android.blockedPermissions = [
      ...config.android.blockedPermissions,
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.CAMERA',
      'android.permission.RECORD_AUDIO',
      'android.permission.POST_NOTIFICATIONS',
    ]
    // Offline circles use text codes, simulated credits and no live due dates.
    const liveOnly = ['expo-camera', 'expo-notifications', 'react-native-android-widget']
    config.plugins = config.plugins.filter((plugin) => !liveOnly.includes(Array.isArray(plugin) ? plugin[0] : plugin))
    delete config.android.googleServicesFile
    delete config.android.intentFilters
    config.extra = {
      cluster: 'solana:devnet',
      l1RpcUrl: 'https://api.devnet.solana.com',
      programId: '88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx',
    }
    return config
  }
  const firebase = process.env.GOOGLE_SERVICES_JSON || config.android.googleServicesFile
  if (existsSync(firebase)) config.android.googleServicesFile = firebase
  else if (process.env.GOOGLE_SERVICES_JSON) throw new Error('Firebase file is missing')
  else delete config.android.googleServicesFile
  return config
}
