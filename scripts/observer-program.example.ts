import type { ApprovedProgram } from '../src/registration/observer-index.js'

const area = { x: 0, y: 0, width: 960, height: 540 }
function scene(sceneKey: string, positions: number[] = []) {
  return {
    sceneKey, manifestVersion: 'sample-v1', width: 960, height: 540, usable: area,
    actors: positions.map((x, i) => ({
      ref: 'p' + (i + 1), sprite: i ? 'orange' : 'blue', anchor: { x, y: 360 },
      offset: { x: -48, y: -128 }, box: { x: x - 48, y: 232, width: 96, height: 128 },
    })),
  }
}

export const pictures = [
  { word: '太阳', date: '2026-01-01', hint: '晴天抬头能看到它。' },
  { word: '小船', date: '2026-01-02', hint: '它能载人过河。' },
]

export function pixels(index: number) {
  return Array.from({ length: 256 }, (_, i) => {
    const x = i % 16
    const y = Math.floor(i / 16)
    if (!index) {
      const r = Math.hypot(x - 7.5, y - 7.5)
      if (r < 4.2) return 'ffbe32'
      if (r < 7.5 && (x === y || x + y === 15 || x === 7 || x === 8 || y === 7 || y === 8)) return 'ff8b31'
    } else {
      if (y >= 13) return '459ddb'
      if (y >= 10 && x >= y - 9 && x <= 24 - y) return 'a65436'
      if (x === 7 && y >= 1 && y < 10) return '374861'
      if (y <= 8 && x >= 8 && x <= y + 5) return 'ec5140'
    }
    return 'd6f4ff'
  }).join('')
}

export function sampleProgram(kind: 'day' | 'guess' | 'none', startsAt: number, ids: number[], students: number[] = []): ApprovedProgram {
  const approvedUntil = startsAt + 3600000
  const slot = { startsAt, windowEndsAt: approvedUntil, retainUntil: approvedUntil }
  if (kind === 'none') return { ...slot, status: 'no_program' }
  if (kind === 'guess') {
    return {
      ...slot, kind, status: 'ready', durationMs: 60000,
      groups: pictures.map(({ hint }, i) => {
        const at = 30000 * i
        return {
          sourceRef: 'drawing' + (i + 1), sequence: i, approvedUntil, pictureId: ids[i]!, hint,
          eventAt: Date.parse('2026-01-04T00:00:00+08:00') + at,
          scene: scene('gallery'), focus: { kind: 'art', box: area, targets: [] },
          segments: [
            { phase: 'question', startMs: at, endMs: at + 10000 },
            { phase: 'hint', startMs: at + 10000, endMs: at + 20000 },
            { phase: 'reveal', startMs: at + 20000, endMs: at + 25000 },
            { phase: 'closing', startMs: at + 25000, endMs: at + 30000 },
          ],
        }
      }),
    }
  }
  const scenes = [
    scene('library', [480]), scene('playground', [360, 600]), scene('playground', [360]), scene('playground'),
  ]
  const captions = ['图书馆里有一位蓝色机器人。', '操场上有蓝色和橙色两位机器人。', '橙色机器人已离开，蓝色机器人还在操场。', '']
  return {
    ...slot, kind, status: 'ready', durationMs: 40000,
    groups: scenes.map((scene, i) => {
      const startMs = 10000 * i
      const targets = scene.actors.map(a => a.ref)
      return {
        sourceRef: 'day' + i, sequence: i, approvedUntil, caption: captions[i]!, scene,
        studentIds: i === 3 ? [] : students.slice(0, i ? 2 : 1),
        eventAt: Date.parse('2026-01-05T15:00:00+08:00') + startMs,
        focus: {
          kind: targets.length === 2 ? 'group' : targets.length ? 'single' : 'environment', targets,
          box: targets.length === 2 ? { x: 260, y: 180, width: 440, height: 240 } : scene.actors[0]?.box ?? area,
        },
        segments: [{ startMs, endMs: startMs + 10000 }],
      }
    }),
  }
}
