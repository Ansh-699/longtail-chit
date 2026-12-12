import React, { useEffect, useRef, useState } from 'react'

const TAU = Math.PI * 2
const colors = [
  ['#e2d3ff', '#ac7aff', '#6f36df', '#491caa'],
  ['#ffefd1', '#ffb464', '#ff7838', '#e64e28'],
  ['#ffdcfa', '#ff98c8', '#f2579a', '#c7276f'],
  ['#d6fff9', '#69e6bf', '#18b99a', '#027c72'],
  ['#e0f4ff', '#89bfff', '#4b85ed', '#2956b2'],
]

function paint(c: CanvasRenderingContext2D, seats: number, winner: number, t: number, angle: number, gaze: number) {
  const ellipse = (x: number, y: number, w: number, h: number, fill: string | CanvasGradient) => {
    c.beginPath()
    c.ellipse(x, y, w, h, 0, 0, TAU)
    c.fillStyle = fill
    c.fill()
  }
  const gradient = (g: CanvasGradient, palette: string[]) => {
    palette.forEach((col, i) => g.addColorStop(i / (palette.length - 1), col))
    return g
  }
  const line = (x: number, y: number, w: number, h: number, ...palette: string[]) =>
    gradient(c.createLinearGradient(x, y, w, h), palette)
  function shadow(x: number, y: number, r: number, depth: number) {
    c.save()
    c.translate(x, y)
    c.scale(1, depth)
    ellipse(0, 0, r, r, gradient(c.createRadialGradient(0, 0, 0, 0, 0, r), ['#36136e55', '#57308a1e', '#6843a800']))
    c.restore()
  }
  function marble(x: number, y: number, r: number, colors: string[]) {
    const g = c.createRadialGradient(x - r * 0.37, y - r * 0.55, 0, x - r * 0.12, y - r * 0.12, r * 1.24)
    gradient(g, colors)
    ellipse(x, y, r, r, g)
    const rim = c.createRadialGradient(x, y, r * 0.73, x, y, r)
    gradient(rim, ['#ffffff00', '#ffffff0a', '#ffffff80'])
    ellipse(x, y, r, r, rim)
    c.save()
    c.translate(x - r * 0.38, y - r * 0.68)
    c.rotate(-0.55)
    ellipse(0, 0, r * 0.23, r * 0.084, '#ffffff7a')
    c.restore()
  }
  function star(x: number, y: number, r: number, fill: string | CanvasGradient) {
    c.beginPath()
    c.moveTo(x, y - r)
    for (let i = 0; i < 4; i++) {
      const a = ((i - 1) * Math.PI) / 2
      c.quadraticCurveTo(
        x + r * (Math.cos(a) - Math.sin(a)) * 0.12,
        y + r * (Math.sin(a) + Math.cos(a)) * 0.12,
        x - Math.sin(a) * r,
        y + Math.cos(a) * r,
      )
    }
    c.fillStyle = fill
    c.fill()
  }
  function mascot(i: number, side: number) {
    const palette = colors[i]
    const blink = Math.sin(t * 1.55 + i * 8.2) > 0.997
    marble(-28, 36, 16, palette)
    marble(28, 36, 16, palette)
    marble(0, -6, 51, palette)
    const turn = side * 0.17 + gaze * 0.28
    c.save()
    c.translate(42 * turn, -2)
    c.scale(Math.cos(turn), 1)
    for (const dir of [-1, 1]) {
      ellipse(dir * 25, 6, 7, 4, '#ff686b68')
      ellipse(dir * 15, -4, 4.6, blink ? 1 : 8.8, '#251741')
      if (!blink) ellipse(dir * 15 - 1, -8, 1.55, 2.3, '#ffffffcd')
    }
    c.beginPath()
    c.arc(0, 4, 6, 0.25, Math.PI - 0.25)
    c.lineWidth = 3
    c.lineCap = 'round'
    c.strokeStyle = '#2e1341'
    c.stroke()
    c.restore()
    const wave = winner === i ? Math.sin(t * 6) * 9 - 28 : Math.sin(t * 2 + i) * 2
    marble(-45, 18, 12, palette)
    marble(45, 18 + wave, 12, palette)
    if (winner === i) {
      c.save()
      c.rotate(-0.13)
      c.beginPath()
      c.moveTo(-21, -52)
      c.lineTo(-26, -76)
      c.lineTo(-11, -66)
      c.lineTo(0, -83)
      c.lineTo(11, -66)
      c.lineTo(26, -76)
      c.lineTo(21, -52)
      c.quadraticCurveTo(0, -46, -21, -52)
      c.fillStyle = line(-25, 0, 25, 0, '#f69710', '#ffde32', '#fffcb5', '#ffbf14', '#f69512')
      c.fill()
      c.lineWidth = 2
      c.strokeStyle = '#c87b1c'
      c.stroke()
      ellipse(0, -62, 4, 5, '#e35a60')
      star(-28, -82, 8, '#fff7da')
      c.restore()
    }
  }
  function coin(y: number, top: boolean) {
    c.save()
    c.translate(0, y)
    if (top) c.rotate(-0.2 + 0.13 * Math.sin(t * 1.3))
    const squash = top ? 0.88 + 0.07 * Math.cos(t) : 0.44
    const r = top ? 59 : 69
    const thickness = top ? 10 : 14
    const gold = line(-r, 0, r, 0, '#ab5317', '#ffb61b', '#fff49b', '#ffac0c', '#f18a00', '#ffcf39', '#b85502')
    ellipse(0, thickness, r, r * squash, gold)
    c.fillStyle = gold
    c.fillRect(-r, 0, r * 2, thickness)
    for (let j = 0; j < 52; j++) {
      const a = (j * Math.PI) / 52
      c.fillStyle = '#a2510542'
      c.fillRect(Math.cos(a) * r, Math.sin(a) * squash * r, 1.4, thickness)
    }
    c.scale(1, squash)
    ellipse(0, 0, r, r, line(-r, -r, r, r, '#fffde7', '#ffe772', '#ffb514', '#fff7a1'))
    ellipse(0, 0, r - 5, r - 5, line(0, -r, 0, r, '#fa9c09', '#fff9c4'))
    ellipse(0, 1, r - 8, r - 8, line(-r, -r, r, r, '#ffcb20', '#ffea62', '#ffbc11', '#ffa613'))
    star(0, 2, r * 0.6, '#ea8504')
    star(0, -1, r * 0.6, line(0, -r, 0, r, '#fffce4', '#fff794', '#ffb118'))
    c.restore()
  }
  c.clearRect(-330, -264, 660, 528)
  shadow(0, 70, 320, 0.54)
  const slope = 0.53
  const radius = 212
  const floor = line(-290, 0, 290, 0, '#9c7bdb', '#dcd0fc', '#b59ae8', '#9878d7', '#e0ccff')
  ellipse(0, 50, 275, 275 * slope, floor)
  c.fillStyle = floor
  c.fillRect(-275, 30, 550, 20)
  ellipse(0, 30, 275, 275 * slope, '#ffffff')
  ellipse(0, 31, 272, 272 * slope, line(-175, -100, 155, 165, '#fff', '#f8f4ff', '#e6d7ff'))
  c.beginPath()
  c.ellipse(0, 30, radius, radius * slope, 0, 0, TAU)
  c.lineWidth = 2
  c.strokeStyle = '#b6a0de'
  c.setLineDash([3, 8])
  c.stroke()
  c.setLineDash([])
  // Project the seat ring from above, drawing the far seats behind the prize.
  const actors = Array.from({ length: seats }, (_, i) => {
    const a = (i * TAU) / seats + angle
    return { id: i, x: Math.sin(a) * radius, z: Math.cos(a) * radius }
  })
  actors.push({ id: -1, x: 0, z: 0 })
  for (const { id, x, z } of actors.sort((a, b) => a.z - b.z)) {
    if (id === -1) {
      shadow(8, 46, 119, 0.45)
      for (let j = 0; j < 4; j++) coin(24 - 16 * j, false)
      coin(-105 + Math.sin(t * 2.1) * 7, true)
      continue
    }
    const scale = 1 + z * 0.00068
    c.save()
    c.translate(x * scale, 30 + z * slope * scale)
    shadow(5, 2, 70, 0.34)
    c.translate(0, -scale * (55 + Math.sin(t * 2 + id) * 4))
    c.scale(scale, scale)
    mascot(id, -x / radius)
    c.restore()
  }
  for (const [x, y, r] of [
    [-251, -110, 17],
    [-226, -133, 7],
    [218, -157, 13],
    [285, 48, 12],
    [-126, 177, 9],
  ]) {
    star(x, y, r * (0.9 + 0.19 * Math.sin(t * 2 + x)), x > 0 ? '#9472ee' : '#ffb42a')
  }
}

// Keep the visitor's motion choice when switching between setup and play.
let motionPaused = false

export default function CircleScene({ seats, winner = -1 }: { seats: number; winner?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const state = useRef({ t: 0, angle: 0 })
  const [paused, pause] = useState(
    () =>
      motionPaused || typeof window === 'undefined' || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => pause(motionPaused || media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    const node = canvas.current!
    const context = node.getContext('2d')
    if (!context) return
    const ctx = context
    const model = state.current
    let frame = 0,
      last = 0,
      gaze = 0,
      target = 0,
      visible = true
    const move = (e: PointerEvent) => {
      const rect = node.getBoundingClientRect()
      target = ((e.clientX - rect.left) / rect.width) * 2 - 1
    }
    const reset = () => {
      target = 0
    }
    function request() {
      if (visible && !document.hidden && !frame) frame = requestAnimationFrame(draw)
    }
    function draw(now: number) {
      frame = 0
      const dt = paused ? 0 : Math.min((now - last) / 1000, 0.05)
      last = now
      model.t += dt
      gaze += (target - gaze) * (1 - Math.exp(-dt * 6))
      const diff = (-Math.max(0, winner) * TAU) / seats - model.angle
      model.angle += Math.atan2(Math.sin(diff), Math.cos(diff)) * (paused ? 1 : 1 - Math.exp(-dt * 4))
      const scale = node.width / 660
      ctx.setTransform(scale, 0, 0, scale, node.width / 2, node.height / 2 + 12 * scale)
      paint(ctx, seats, winner, model.t, model.angle + Math.sin(model.t * 0.85) * 0.08 + gaze * 0.14, gaze)
      if (!paused) request()
    }
    const resize = new ResizeObserver(() => {
      node.width = Math.max(1, Math.round(node.clientWidth * Math.min(devicePixelRatio, 2)))
      node.height = Math.round((node.width * 500) / 660)
      // Setting the canvas dimensions erases it. Repaint before this frame is presented.
      cancelAnimationFrame(frame)
      draw(performance.now())
    })
    const viewer = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting
      request()
    })
    resize.observe(node)
    viewer.observe(node)
    node.addEventListener('pointermove', move)
    node.addEventListener('pointerleave', reset)
    document.addEventListener('visibilitychange', request)
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      viewer.disconnect()
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerleave', reset)
      document.removeEventListener('visibilitychange', request)
    }
  }, [seats, winner, paused])
  return (
    <div style={{ position: 'relative', width: '100%', aspectRatio: '660/500' }}>
      <canvas ref={canvas} aria-hidden style={{ width: '100%', height: '100%', display: 'block' }} />
      <button
        type="button"
        aria-label={paused ? 'Play circle animation' : 'Pause circle animation'}
        onClick={() => {
          motionPaused = !paused
          pause(motionPaused)
        }}
        style={{
          position: 'absolute',
          right: 8,
          bottom: 8,
          width: 40,
          height: 40,
          display: 'grid',
          placeItems: 'center',
          color: '#352355',
          background: '#ffffffcc',
          border: '1px solid #e5dff5',
          borderRadius: '50%',
          cursor: 'pointer',
        }}
      >
        <svg width={16} height={16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d={paused ? 'M3 2L14 8L3 14Z' : 'M4 2H6.5V14H4ZM9.5 2H12V14H9.5Z'} />
        </svg>
      </button>
    </div>
  )
}
