/** One small palette and the few shared styles. */
import { StyleSheet } from 'react-native'

export const color = {
  ink: '#14213d',
  paper: '#fbfaf7',
  line: '#e3ded3',
  accent: '#0b6e4f',
  warn: '#b3541e',
  bad: '#a4161a',
  muted: '#6b705c',
  card: '#ffffff',
}

export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.paper, padding: 16 },
  card: {
    backgroundColor: color.card,
    borderRadius: 14,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: color.line,
  },
  title: { fontSize: 20, fontWeight: '700', color: color.ink },
  text: { fontSize: 15, color: color.ink },
  muted: { fontSize: 13, color: color.muted },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  button: {
    backgroundColor: color.accent,
    borderRadius: 12,
    paddingVertical: 14,
    paddingHorizontal: 18,
    alignItems: 'center',
    minHeight: 48,
    justifyContent: 'center',
  },
  buttonQuiet: {
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: color.line,
    minHeight: 48,
    justifyContent: 'center',
  },
  buttonText: { color: '#ffffff', fontSize: 16, fontWeight: '600' },
  buttonQuietText: { color: color.ink, fontSize: 15, fontWeight: '600' },
  input: {
    borderWidth: 1,
    borderColor: color.line,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
    color: color.ink,
    backgroundColor: color.card,
    minHeight: 48,
  },
  error: { color: color.bad, fontSize: 14, marginTop: 8 },
  attribution: { fontSize: 12, color: color.muted, textAlign: 'center', marginTop: 8 },
})
