import type { ReactNode } from 'react'
import { useMay } from '../account.js'
import { routePath } from '../route.js'

// A student named on another page (the clubs, the weekly review, the record): a link to 查学生 with that student open,
// for an account that may open 查学生 (customer service and the admin); for any other, the name alone. A soft chip, as
// every link of the pages: no underline.

export function StudentLink({ studentId, children }: { studentId: number; children: ReactNode }) {
  const may = useMay('cs')
  if (!may) return <>{children}</>
  return (
    <a
      href={routePath('students', studentId)}
      className="inline-flex items-center rounded-md border border-accent-soft bg-accent-soft/30 px-2 py-0.5 text-xs font-medium text-accent-dark transition-colors hover:border-accent hover:bg-accent-soft/60"
    >
      {children}
    </a>
  )
}
