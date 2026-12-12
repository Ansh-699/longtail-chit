import React, { memo, useEffect, useState } from 'react'
import { AccessibilityInfo, Animated, Easing, Pressable, useAnimatedValue, View } from 'react-native'
import Svg, { Circle, Defs, Ellipse, LinearGradient, Path, RadialGradient, Stop } from 'react-native-svg'

import { color, seatsPalette as shades } from './theme.ts'

// Both three and five seats land exactly on a sample. The native driver
// interpolates the projected orbit without running JavaScript on each frame.
const orbit = Array.from({ length: 61 }, (_, i) => i / 60)
let motionPaused = false

export default memo(function CircleScene({ seats, winner = -1 }: { seats: number; winner?: number }) {
  const [unit, setUnit] = useState(0)
  const [reduced, setReduced] = useState(true)
  const [paused, setPaused] = useState(motionPaused)
  const moving = !paused && !reduced
  const target = Math.max(0, winner) / seats
  const turn = useAnimatedValue(target)
  const float = useAnimatedValue(0)

  useEffect(() => {
    let loading = true
    const pref = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      loading = false
      setReduced(enabled)
    })
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (loading) setReduced(enabled)
      })
      .catch(() => {})
    return () => {
      loading = false
      pref.remove()
    }
  }, [])

  useEffect(() => {
    if (!moving) return
    float.setValue(0)
    const hover = Animated.loop(
      Animated.timing(float, {
        toValue: 1,
        duration: 4500,
        easing: Easing.linear,
        useNativeDriver: true,
        isInteraction: false,
      }),
    )
    hover.start()
    return () => hover.stop()
  }, [float, moving])

  useEffect(() => {
    if (!moving) {
      turn.setValue(target)
      return
    }
    const rotation = Animated.timing(turn, {
      toValue: target,
      duration: 850,
      easing: Easing.inOut(Easing.cubic),
      useNativeDriver: true,
      isInteraction: false,
    })
    rotation.start()
    return () => rotation.stop()
  }, [moving, target, turn])

  return (
    <View style={{ flex: 1 }} onLayout={(e) => setUnit(e.nativeEvent.layout.width / 330)}>
      <Svg width="100%" height="100%" viewBox="0 0 330 250">
        <Ellipse cx={165} cy={154} rx={143} ry={74} fill="#c8b3ec" />
        <Ellipse cx={165} cy={144} rx={143} ry={74} fill="#ede4ff" stroke="white" strokeWidth={3} />
        <Ellipse cx={165} cy={144} rx={108} ry={61} fill="none" stroke="#b29bdd" strokeDasharray="3 5" />
      </Svg>
      {unit > 0 && (
        <>
          {Array.from({ length: seats }, (_, i) => {
            const project = (fn: (x: number, z: number) => number) =>
              turn.interpolate({
                inputRange: orbit,
                outputRange: orbit.map((position) => {
                  const angle = (i / seats - position) * Math.PI * 2
                  return fn(Math.sin(angle), Math.cos(angle))
                }),
              })
            return (
              <Animated.View
                key={i}
                style={{
                  position: 'absolute',
                  width: 88 * unit,
                  height: 88 * unit,
                  left: 121 * unit,
                  top: 74 * unit,
                  zIndex: project((_, z) => 10 + z * 8),
                  transform: [
                    { translateX: project((x) => x * 108 * unit) },
                    { translateY: project((_, z) => z * 61 * unit) },
                    { scale: project((_, z) => 1 + 0.12 * z) },
                  ],
                }}
              >
                <Svg width="100%" height="100%" viewBox="-44 -44 88 88">
                  <Defs>
                    <RadialGradient id="seat" cx="31%" cy="19%" r="83%">
                      <Stop offset="0" stopColor="#ffffff" />
                      <Stop offset="1" stopColor={shades[i]} />
                    </RadialGradient>
                  </Defs>
                  <Ellipse cy={26} rx={30} ry={9} fill="#6f4bbd" opacity={0.17} />
                  <Circle cx={-13} cy={20} r={9} fill={shades[i]} />
                  <Circle cx={13} cy={20} r={9} fill={shades[i]} />
                  <Circle r={26} fill="url(#seat)" />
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
                </Svg>
              </Animated.View>
            )
          })}
          <View
            style={{
              position: 'absolute',
              left: 125 * unit,
              top: 96 * unit,
              width: 80 * unit,
              height: 64 * unit,
              zIndex: 10,
            }}
          >
            <Svg width="100%" height="100%" viewBox="-40 -19 80 64">
              {[24, 16, 8, 0].map((y) => (
                <Ellipse key={y} cy={y} rx={36} ry={15} fill="#ffda5c" stroke="#ffab1b" strokeWidth={3} />
              ))}
            </Svg>
          </View>
          <Animated.View
            style={{
              position: 'absolute',
              left: 131 * unit,
              top: 43 * unit,
              width: 68 * unit,
              height: 68 * unit,
              zIndex: 10,
              transform: [
                { perspective: 420 * unit },
                {
                  translateY: float.interpolate({
                    inputRange: orbit,
                    outputRange: orbit.map((p) => -5 * unit * Math.sin(2 * Math.PI * p)),
                  }),
                },
                {
                  rotateY: float.interpolate({
                    inputRange: orbit,
                    outputRange: orbit.map((p) => (-28 * Math.cos(2 * Math.PI * p)).toFixed(3) + 'deg'),
                  }),
                },
                { rotateZ: '-12deg' },
              ],
            }}
          >
            <Svg width="100%" height="100%" viewBox="-34 -34 68 68">
              <Defs>
                <LinearGradient id="gold" x1="0%" y1="0%" x2="95%" y2="85%">
                  <Stop offset="0" stopColor="#fffacc" />
                  <Stop offset="1" stopColor="#ffb21a" />
                </LinearGradient>
              </Defs>
              <Circle cy={3} r={30} fill="#e78b15" />
              <Circle r={29} fill="url(#gold)" stroke="#ffcd30" strokeWidth={3} />
              <Path d="M0 -19Q2 -2 19 0Q2 2 0 19Q-2 2 -19 0Q-2 -2 0 -19" fill="#fff9b6" />
            </Svg>
          </Animated.View>
        </>
      )}
      {!reduced && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={paused ? 'Play circle animation' : 'Pause circle animation'}
          onPress={() => {
            motionPaused = !paused
            setPaused(motionPaused)
          }}
          style={{
            position: 'absolute',
            right: 0,
            bottom: 0,
            width: 44,
            height: 44,
            borderRadius: 22,
            zIndex: 20,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: color.card,
            borderColor: color.line,
            borderWidth: 1,
          }}
        >
          <Svg width={16} height={16} viewBox="0 0 16 16">
            <Path fill={color.ink} d={paused ? 'M3 2L14 8L3 14Z' : 'M4 2H6.5V14H4ZM9.5 2H12V14H9.5Z'} />
          </Svg>
        </Pressable>
      )}
    </View>
  )
})
