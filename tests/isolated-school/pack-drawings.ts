import sharp, { type Sharp } from 'sharp'

// The drawings of the picture pack (picture-pack.ts): figures of one colour, coloured characters, and wide ones. All of
// them come from numbers alone, the same at every run; nobody's real picture is among them.

/** Numbers from 0 to 1, the same for the same seed (mulberry32). */
export function numbers(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ---- Of one colour ----

export type Colour = readonly [number, number, number]

/** How far apart two colours are: the most any one of red, green and blue differs by. */
export const apart = (a: Colour, b: Colour) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!)))

/** 300 colours, any two at least 42 apart, without the greys, black and white: those are too like a page. */
export function plainColours(): Colour[] {
  const steps = [0, 42, 84, 126, 168, 210, 252]
  const all = steps.flatMap((r) => steps.flatMap((g) => steps.map((b): Colour => [r, g, b])))
  const spread = (c: Colour) => Math.max(...c) - Math.min(...c)
  const light = (c: Colour) => c[0] + c[1] + c[2]
  // Greys first out, then what is nearest to white or to black.
  const kept = all
    .filter((c) => spread(c) > 0)
    .sort((a, b) => spread(b) - spread(a) || Math.abs(light(a) - 378) - Math.abs(light(b) - 378) || light(a) - light(b))
    .slice(0, 300)
  // Those next to each other in the pack stand next to each other in the group picture: far apart is easier to look at.
  return kept.map((_, i) => kept[(i * 131) % 300]!)
}

export const PLAIN = { width: 400, height: 800 }

/** Whether a pixel is the figure's: a head, a body with the arms held out, and two legs, reaching every edge. */
function inFigure(x: number, y: number): boolean {
  const oval = (cx: number, cy: number, rx: number, ry: number) => ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 <= 1
  if (oval(200, 130, 115, 130)) return true
  // The neck, the body, the arms with a round hand at each end, the legs and the shoes.
  if (y >= 250 && y < 290 && x >= 160 && x < 240) return true
  if (y >= 285 && y < 560 && Math.abs(x + 0.5 - 200) < 95 + (y - 285) * 0.12) return true
  if (y >= 310 && y < 375 && x >= 30 && x < 370) return true
  if (oval(32, 342, 32, 40) || oval(368, 342, 32, 40)) return true
  if (y >= 550 && y < 770 && ((x >= 100 && x < 185) || (x >= 215 && x < 300))) return true
  return y >= 755 && ((x >= 70 && x < 188) || (x >= 212 && x < 330))
}

let mask: Buffer | undefined

export function plainFigure(colour: Colour): Sharp {
  const { width, height } = PLAIN
  if (mask === undefined) {
    mask = Buffer.alloc(width * height)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (inFigure(x, y)) mask[y * width + x] = 255
  }
  const data = Buffer.alloc(width * height * 4)
  // The clear part has the colour too: scaled down, an edge is mixed with it.
  for (let i = 0; i < mask.length; i++) data.set([...colour, mask[i]!], i * 4)
  return sharp(data, { raw: { width, height, channels: 4 } })
}

// ---- Coloured characters ----

const hsl = (h: number, s: number, l: number) => `hsl(${Math.round(((h % 360) + 360) % 360)} ${Math.round(s)}% ${Math.round(l)}%)`

/**
 * A character `width` by `height` to its last pixel, as SVG: hair, a face, clothes with a pattern, folds and shadows, in
 * its own colours and proportions. `wide`: with the arms held out, for a figure wider than it is high.
 */
export function character(seed: number, width: number, height: number, wide = false): string {
  const next = numbers(seed * 7919 + 13)
  const between = (a: number, b: number) => a + (b - a) * next()
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!
  // Drawn in a space 1000 high.
  const W = (width / height) * 1000
  const c = W / 2
  const hair = between(0, 360)
  const top = between(0, 360)
  const low = top + between(60, 300)
  const skin = between(18, 34)
  const robot = next() < 0.3
  const headH = between(300, 380)
  const headW = Math.min(W * 0.86, headH * between(0.86, 1.02))
  const headY = 60 + headH / 2
  const bodyTop = 60 + headH - 25
  const bodyLow = between(690, 760)
  const bodyW = Math.min(W * 0.56, between(210, 300))
  const eyeY = headY + headH * 0.08
  const eyeX = headW * between(0.19, 0.25)
  const eyeR = headH * between(0.06, 0.085)
  const strands = Array.from({ length: 16 }, (_, i) => {
    const x = c - headW / 2 + (headW * (i + 0.5)) / 16
    return `<path d="M${x.toFixed(1)} ${(60 + between(4, 30)).toFixed(1)} q${between(-22, 22).toFixed(1)} ${(headH * 0.2).toFixed(1)} ${between(-14, 14).toFixed(1)} ${(headH * between(0.28, 0.44)).toFixed(1)}" stroke="${hsl(hair, 55, between(22, 60))}" stroke-width="${between(3, 9).toFixed(1)}" fill="none" stroke-linecap="round" opacity=".75"/>`
  }).join('')
  const kind = pick(['stripes', 'dots', 'checks', 'plain'] as const)
  const step = between(26, 54)
  const pattern = {
    stripes: `<path d="M0 0H${step}" stroke="${hsl(low, 60, 82)}" stroke-width="${(step * 0.7).toFixed(1)}"/>`,
    dots: `<circle cx="${step / 2}" cy="${step / 2}" r="${(step * 0.24).toFixed(1)}" fill="${hsl(low, 70, 80)}"/>`,
    checks: `<path d="M0 0h${step / 2}v${step / 2}h-${step / 2}zM${step / 2} ${step / 2}h${step / 2}v${step / 2}h-${step / 2}z" fill="${hsl(low, 45, 40)}" opacity=".5"/>`,
    plain: '',
  }[kind]
  const folds = Array.from({ length: 7 }, () => {
    const x = c + between(-bodyW * 0.42, bodyW * 0.42)
    return `<path d="M${x.toFixed(1)} ${between(bodyTop + 60, bodyLow - 120).toFixed(1)} q${between(-20, 20).toFixed(1)} 50 ${between(-16, 16).toFixed(1)} ${between(80, 150).toFixed(1)}" stroke="${hsl(top, 50, 24)}" stroke-width="${between(2, 6).toFixed(1)}" fill="none" opacity=".4"/>`
  }).join('')
  const face = robot
    ? `<rect x="${c - headW * 0.38}" y="${headY - headH * 0.12}" width="${headW * 0.76}" height="${headH * 0.42}" rx="34" fill="#132033"/>`
    : `<ellipse cx="${c}" cy="${headY + headH * 0.1}" rx="${headW * 0.39}" ry="${headH * 0.36}" fill="url(#skin)"/>`
  const eyes = [-1, 1]
    .map((side) => {
      const x = c + side * eyeX
      return `<ellipse cx="${x}" cy="${eyeY}" rx="${eyeR * 0.82}" ry="${eyeR}" fill="${robot ? hsl(hair, 90, 66) : hsl(hair + 40, 60, 26)}"/><circle cx="${x - eyeR * 0.25}" cy="${eyeY - eyeR * 0.36}" r="${eyeR * 0.3}" fill="#fff"/><ellipse cx="${x + side * eyeR * 0.9}" cy="${eyeY + eyeR * 1.7}" rx="${eyeR}" ry="${eyeR * 0.5}" fill="#ff7d6e" opacity=".45"/>`
    })
    .join('')
  const crisp = 'shape-rendering="crispEdges"'
  // What reaches each edge exactly: a hat or an aerial above, shoes below, and the hands, or a cape, at the sides.
  const hat = robot
    ? `<path d="M${c} 20V80" stroke="${hsl(hair, 40, 45)}" stroke-width="12"/><rect ${crisp} x="${c - 26}" y="0" width="52" height="46" fill="${hsl(low, 80, 55)}"/>`
    : `<path d="M${c - headW * 0.36} 90 L${c - 40} 0 H${c + 40} L${c + headW * 0.36} 90 Z" fill="${hsl(low, 60, 45)}"/><rect ${crisp} x="${c - 40}" y="0" width="80" height="14" fill="${hsl(low, 70, 70)}"/>`
  const armY = bodyTop + 50
  const sleeve = wide ? 74 : 60
  const reach = wide || next() < 0.5
  const arms = reach
    ? `<path d="M${c - bodyW * 0.4} ${armY + 20} Q${c * 0.4} ${armY + between(10, 90)} 24 ${armY + 60} M${c + bodyW * 0.4} ${armY + 20} Q${W - c * 0.4} ${armY + between(10, 90)} ${W - 24} ${armY + 60}" stroke="url(#top)" stroke-width="${sleeve}" fill="none"/>
       <rect ${crisp} x="0" y="${armY + 26}" width="44" height="66" rx="0" fill="url(#skin)"/><rect ${crisp} x="${W - 44}" y="${armY + 26}" width="44" height="66" fill="url(#skin)"/>`
    : `<path d="M${c} ${bodyTop + 10} L0 ${bodyLow + 90} H${W} Z" fill="${hsl(low, 50, 38)}"/><path ${crisp} d="M0 ${bodyLow + 60}h34v60h-34zM${W - 34} ${bodyLow + 60}h34v60h-34z" fill="${hsl(low, 50, 32)}"/>
       <path d="M${c - bodyW * 0.42} ${armY + 20} q-46 90 -14 190 M${c + bodyW * 0.42} ${armY + 20} q46 90 14 190" stroke="url(#top)" stroke-width="${sleeve}" fill="none" stroke-linecap="round"/>`
  const legs = [-1, 1]
    .map((side) => {
      const x = c + side * bodyW * 0.24
      return `<rect x="${x - bodyW * 0.17}" y="${bodyLow - 30}" width="${bodyW * 0.34}" height="${970 - bodyLow}" fill="url(#low)"/><rect x="${x - bodyW * 0.21}" y="920" width="${bodyW * 0.42}" height="60" rx="22" fill="${hsl(hair, 40, 26)}"/><rect ${crisp} x="${x - bodyW * 0.21}" y="965" width="${bodyW * 0.42}" height="35" fill="${hsl(hair, 40, 18)}"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${W} 1000" preserveAspectRatio="none">
<defs>
<linearGradient id="skin" x1="0" y1="0" x2=".4" y2="1"><stop offset="0" stop-color="${hsl(skin, 80, 86)}"/><stop offset="1" stop-color="${hsl(skin, 62, between(56, 74))}"/></linearGradient>
<linearGradient id="hair" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${hsl(hair, 62, 58)}"/><stop offset="1" stop-color="${hsl(hair, 58, 26)}"/></linearGradient>
<linearGradient id="top" gradientUnits="userSpaceOnUse" x1="0" y1="${bodyTop}" x2="${W}" y2="${bodyLow}"><stop offset="0" stop-color="${hsl(top, 68, 66)}"/><stop offset="1" stop-color="${hsl(top, 62, 36)}"/></linearGradient>
<linearGradient id="low" x1="0" y1="0" x2="1" y2=".3"><stop offset="0" stop-color="${hsl(low, 45, 52)}"/><stop offset="1" stop-color="${hsl(low, 45, 26)}"/></linearGradient>
<radialGradient id="shade" cx=".35" cy=".25" r=".9"><stop offset=".5" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".34"/></radialGradient>
<pattern id="cloth" width="${step}" height="${step}" patternUnits="userSpaceOnUse" patternTransform="rotate(${Math.round(between(0, 90))})">${pattern}</pattern>
</defs>
<ellipse cx="${c}" cy="${headY + 20}" rx="${headW / 2}" ry="${headH / 2 + (robot ? 0 : between(10, 60))}" fill="url(#hair)"/>
${arms}${legs}
<path d="M${c - bodyW * 0.36} ${bodyTop} H${c + bodyW * 0.36} Q${c + bodyW * 0.52} ${bodyTop + 60} ${c + bodyW * 0.5} ${bodyLow} H${c - bodyW * 0.5} Q${c - bodyW * 0.52} ${bodyTop + 60} ${c - bodyW * 0.36} ${bodyTop} Z" fill="url(#top)"/>
<path d="M${c - bodyW * 0.36} ${bodyTop} H${c + bodyW * 0.36} Q${c + bodyW * 0.52} ${bodyTop + 60} ${c + bodyW * 0.5} ${bodyLow} H${c - bodyW * 0.5} Q${c - bodyW * 0.52} ${bodyTop + 60} ${c - bodyW * 0.36} ${bodyTop} Z" fill="url(#cloth)"/>
${folds}
<ellipse cx="${c}" cy="${bodyTop + 14}" rx="${bodyW * 0.34}" ry="26" fill="#000" opacity=".28"/>
${face}${eyes}
<path d="M${c - 22} ${eyeY + eyeR * 2.5} q22 ${between(8, 26).toFixed(1)} 44 0" stroke="${robot ? hsl(hair, 90, 70) : '#8a3b32'}" stroke-width="6" fill="none" stroke-linecap="round"/>
${robot ? '' : `<path d="M${c - headW * 0.46} ${headY} Q${c - headW * 0.4} 66 ${c} 66 Q${c + headW * 0.4} 66 ${c + headW * 0.46} ${headY} Q${c + headW * 0.2} ${headY - headH * 0.2} ${c + between(-60, 60)} ${headY - headH * 0.12} Q${c - headW * 0.2} ${headY - headH * 0.22} ${c - headW * 0.46} ${headY} Z" fill="url(#hair)"/>${strands}`}
<ellipse cx="${c}" cy="${headY + 10}" rx="${headW / 2}" ry="${headH / 2}" fill="url(#shade)"/>
${hat}
</svg>`
}

/** The character in a picture with `margin` clear pixels all round it. */
export function drawCharacter(seed: number, width: number, height: number, p: { wide?: boolean; margin: number }): Sharp {
  return sharp(Buffer.from(character(seed, width, height, p.wide)), { density: 72 }).extend({
    top: p.margin, bottom: p.margin, left: p.margin, right: p.margin, background: { r: 0, g: 0, b: 0, alpha: 0 },
  })
}
