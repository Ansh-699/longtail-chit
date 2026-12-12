// EAS supplies the Firebase file as a path. Offline practice needs no Firebase.
const { existsSync } = require('node:fs')
module.exports = ({ config }) => {
  const firebase = process.env.GOOGLE_SERVICES_JSON || config.android.googleServicesFile
  if (existsSync(firebase)) config.android.googleServicesFile = firebase
  else if (process.env.GOOGLE_SERVICES_JSON) throw new Error('Firebase file is missing')
  else delete config.android.googleServicesFile
  return config
}
