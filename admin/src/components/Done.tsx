import { useFocusOnMount } from '../focus.js'

/** Said once something is done; it takes the focus the dialog's button had. Keyed by the time, so each is said anew. */
export function Done({ text }: { text: string }) {
  const self = useFocusOnMount<HTMLParagraphElement>()
  return (
    <p ref={self} tabIndex={-1} className="rounded-md bg-green-50 px-4 py-3 text-sm text-green-800" role="status">
      {text}
    </p>
  )
}
