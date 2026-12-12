import React from 'react'
import Svg, { Circle, Defs, Ellipse, G, Path, RadialGradient, Stop } from 'react-native-svg'

import { seatsPalette as shades } from './theme.ts'

// Expo resolves CircleScene.web.tsx in the browser. Phones draw the same seats
// around the pot without starting a WebView or needing a network connection.
export default function CircleScene({ seats, winner = -1 }: { seats: number; winner?: number }) {
  const ring = Array.from({ length: seats }, (_, i) => {
    const angle = ((i - Math.max(0, winner)) * Math.PI * 2) / seats
    return { i, x: Math.sin(angle) * 108, z: Math.cos(angle) }
  }).sort((a, b) => a.z - b.z)
  const seat = ({ i, x, z }: (typeof ring)[number]) => (
    <G key={i} transform={`translate(${165 + x} ${108 + z * 61}) scale(${1 + 0.12 * z})`}>
      <Ellipse cy={26} rx={30} ry={9} fill="#6f4bbd" opacity={0.17} />
      <Circle cx={-13} cy={20} r={9} fill={shades[i]} />
      <Circle cx={13} cy={20} r={9} fill={shades[i]} />
      <Circle r={26} fill={`url(#seat${i})`} />
      <Ellipse cx={-8} cy={-2} rx={2.4} ry={4.4} fill="#241a43" />
      <Ellipse cx={8} cy={-2} rx={2.4} ry={4.4} fill="#241a43" />
      <Path d="M-3 2Q0 8 3 2" stroke="#241a43" strokeWidth={1.6} fill="none" strokeLinecap="round" />
      {i === winner && (
        <Path
          d="M-13 -38L-6 -32L0 -42L6 -32L13 -38L11 -25Q0 -22 -11 -25Z"
          fill="#ffdd55"
          stroke="#df8c05"
          strokeWidth={1.6}
        />
      )}
    </G>
  )
  return (
    <Svg width="100%" height="100%" viewBox="0 0 330 230">
      <Defs>
        {shades.map((color, i) => (
          <RadialGradient id={`seat${i}`} key={color} cx="31%" cy="19%" r="83%">
            <Stop offset="0" stopColor="#ffffff" />
            <Stop offset="1" stopColor={color} />
          </RadialGradient>
        ))}
      </Defs>
      <Ellipse cx={165} cy={144} rx={143} ry={74} fill="#c8b3ec" />
      <Ellipse cx={165} cy={134} rx={143} ry={74} fill="#ede4ff" stroke="white" strokeWidth={3} />
      <Ellipse cx={165} cy={134} rx={108} ry={61} fill="none" stroke="#b29bdd" strokeDasharray="3 5" />
      {ring.filter((s) => s.z < 0).map(seat)}
      {[129, 121, 113, 105].map((y) => (
        <Ellipse key={y} cx={165} cy={y} rx={36} ry={15} fill="#ffda5c" stroke="#ffab1b" strokeWidth={3} />
      ))}
      <Circle cx={165} cy={69} r={28} fill="#ffcf37" stroke="#ffb100" strokeWidth={4} />
      <Path d="M165 50Q167 67 184 69Q167 71 165 88Q163 71 146 69Q163 67 165 50" fill="#fff9b6" />
      {ring.filter((s) => s.z >= 0).map(seat)}
    </Svg>
  )
}
