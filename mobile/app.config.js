// app.json holds the devnet deployment every build of this tree talks to (`extra`, all public).
// CHIT_DEVNET_APK=1 names the build that is published beside the older practice APK.
// EAS supplies the Firebase file as a path; a build without one has no push messages.
const { existsSync } = require('node:fs')
module.exports = ({ config }) => {
  if (process.env.CHIT_DEVNET_APK === '1') {
    config.name = 'Chit Devnet'
    config.android.package = 'in.ansht.chit.devnet'
  }
  const firebase = process.env.GOOGLE_SERVICES_JSON || config.android.googleServicesFile
  if (existsSync(firebase)) config.android.googleServicesFile = firebase
  else if (process.env.GOOGLE_SERVICES_JSON) throw new Error('Firebase file is missing')
  else delete config.android.googleServicesFile
  return config
}
