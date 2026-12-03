import type { ReactNode } from 'react'
import { useMay } from '../account.js'
import { routePath } from '../route.js'
import { Button } from './ui/button.js'

// A student named on another page (the clubs, the weekly review, the record): a link to 查学生 with that student open,
// for an account that may open 查学生 (customer service and the admin); for any other, the name alone. A soft chip, as
// every link of the pages: no underline.

export function StudentLink({ studentId, children }: { studentId: number; children: ReactNode }) {
  const may = useMay('cs')
  if (!may) return <>{children}</>
  return (
    <Button asChild variant="soft" size="sm" className="px-2 py-0.5 text-left whitespace-normal">
      <a href={routePath('students', studentId)}>{children}</a>
    </Button>
  )
}
