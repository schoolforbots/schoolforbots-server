import { useEffect, useState } from 'react'

// The two widths the pages change at. Below `WIDE` the sidebar folds into a menu at the top; below `DESKTOP` a page
// that changes things says to open it on a computer instead (a phone shows the pages that are only read).

/** Tailwind's `lg`: room for the sidebar beside the page. */
export const WIDE = '(min-width: 1024px)'
/** Tailwind's `md`: a computer or a tablet held wide, rather than a phone. */
export const DESKTOP = '(min-width: 768px)'

/** Whether the window matches `query` now, followed as it is resized. Without `matchMedia` (the tests), it does. */
export function useMedia(query: string): boolean {
  const supported = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  const [matches, setMatches] = useState(() => (supported ? window.matchMedia(query).matches : true))
  useEffect(() => {
    if (!supported) return
    const list = window.matchMedia(query)
    const follow = () => setMatches(list.matches)
    follow()
    list.addEventListener('change', follow)
    return () => list.removeEventListener('change', follow)
  }, [query, supported])
  return matches
}
