// Inputs for both producers and the gateway. Only the synthetic clock advances.
export const campus = Date.parse('2026-12-17T01:15:00Z')
export const time = (offset = 0) => new Date(campus + offset).toISOString()
export const person = { studentId: 1 }
export const visit = (expiry: number) => ({ ...person, expiresAt: time(expiry) })
export const room = {
  division: 'primary', slot: 'morning', classNo: 1, startsAt: time(-900000), endsAt: time(900000),
  teacher: { name: '周老师' }, kind: 'study', title: null, step: { name: 'doors', segment: null, segments: 0 },
  students: [person],
}
export const table = {
  tableId: 'a', table: 1, playing: false, gamesPlayed: 0, waiting: [], spectators: [],
  seats: [
    { seat: 0, online: false, player: { bot: false, person } },
    { seat: 1, online: true, player: { bot: true, name: '陪练' } },
    { seat: 2, online: false, player: null },
  ],
}
export const classSource = (offset = 0, classrooms = [room]) => ({
  version: 1, source: 'class', sampledAt: time(offset), payload: { classrooms },
})
export const clubSource = (overrides: Record<string, unknown> = {}, offset = 0) => ({
  version: 1, source: 'club', sampledAt: time(offset),
  payload: {
    open: true, lobby: [], tables: [], square: { open: true, students: [], conversations: [] },
    poetry: { jielong: [], poemle: [] }, library: { reading: [], wall: [] },
    playground: { students: [] }, art: { students: [] }, ...overrides,
  },
})
