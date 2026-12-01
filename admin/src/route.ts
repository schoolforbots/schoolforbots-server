import { useEffect, useState } from 'react'

// Where the admin is, in the address after `#`: `#/page` and, for a page that has more, `#/page/more` (a student's
// number, a week). Only the part after `#` changes, so the relative `api/...` and the built files are found from any
// page, and the admin path stays out of the built front end. Going to a page adds it to the history: the browser's
// back button goes back to the page before.

export interface Route {
  /** The page's key: the first part of the path; '' for none. */
  page: string
  /** The rest of the path, split at `/`. */
  rest: string[]
}

/** The route in an address's hash. An old address (`#review`, before the paths) is read as `#/review`. */
export function parseRoute(hash: string): Route {
  const path = hash.replace(/^#\/?/, '')
  const [page = '', ...rest] = path.split('/').map((part) => decodeURIComponent(part))
  return { page, rest: rest.filter((part) => part !== '') }
}

export function routePath(page: string, ...rest: (string | number)[]): string {
  return `#/${[page, ...rest].map((part) => encodeURIComponent(String(part))).join('/')}`
}

/** Goes to a page; `replace` for a move the back button should not come back to (a page that is not there). */
export function navigate(page: string, rest: (string | number)[] = [], replace = false): void {
  const next = routePath(page, ...rest)
  if (window.location.hash === next) return
  if (replace) {
    window.history.replaceState(null, '', next)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else window.location.hash = next
}

/** The route now, followed as the address changes (a link, the back button, a page going elsewhere). */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash))
  useEffect(() => {
    const follow = () => setRoute(parseRoute(window.location.hash))
    window.addEventListener('hashchange', follow)
    window.addEventListener('popstate', follow)
    return () => {
      window.removeEventListener('hashchange', follow)
      window.removeEventListener('popstate', follow)
    }
  }, [])
  return route
}
