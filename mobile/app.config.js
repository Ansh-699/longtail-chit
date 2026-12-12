// EAS supplies the Firebase file as a path. Offline practice needs no Firebase.
const { existsSync } = require('node:fs')
module.exports = ({ config }) => {
  if (process.env.CHIT_PRACTICE_APK === '1') {
    config.name = 'Chit Practice'
    config.scheme = 'chit-practice'
    config.android.package = 'in.ansht.chit.practice'
    delete config.android.googleServicesFile
    delete config.android.intentFilters
    config.extra = { cluster: 'solana:devnet', l1RpcUrl: 'https://api.devnet.solana.com' }
    return config
  }
  const firebase = process.env.GOOGLE_SERVICES_JSON || config.android.googleServicesFile
  if (existsSync(firebase)) config.android.googleServicesFile = firebase
  else if (process.env.GOOGLE_SERVICES_JSON) throw new Error('Firebase file is missing')
  else delete config.android.googleServicesFile
  return config
}
