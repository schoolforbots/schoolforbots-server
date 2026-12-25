import type { StudentStatus } from '../api.js'
import { STATUS_NAMES } from '../labels.js'
import { Badge, type Tone } from '../ui.js'

/** The colour of a status's badge: in class green, suspended yellow, expelled red, the rest grey. */
const TONES: Record<StudentStatus, Tone> = {
  pending: 'gray',
  waitlisted: 'gray',
  active: 'green',
  suspended: 'yellow',
  dropped: 'gray',
  expelled: 'red',
}

/** Where a student stands, as a badge. */
export function StudentStatusBadge({ status, className }: { status: StudentStatus; className?: string }) {
  return (
    <Badge tone={TONES[status]} className={className}>
      {STATUS_NAMES[status]}
    </Badge>
  )
}
