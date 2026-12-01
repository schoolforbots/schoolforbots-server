import { useState } from 'react'
import type { ApiError } from '../api.js'
import { useMay } from '../account.js'
import { Button } from '../ui.js'

// An email or an address, masked as the server sends it (`ow***@example.com`, `203.0.113.*`). The admin may ask for
// the whole of it: the server records the asking before it answers, and the button says so. Other accounts see the
// mask alone.

export function Masked({ masked, reveal, what }: { masked: string; reveal: () => Promise<string | null>; what: string }) {
  const mayReveal = useMay()
  const [whole, setWhole] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()

  async function show() {
    setBusy(true)
    setFailure(undefined)
    try {
      setWhole(await reveal())
    } catch (error) {
      setFailure((error as ApiError).message)
    } finally {
      setBusy(false)
    }
  }

  if (whole !== undefined) {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span className="font-medium break-all text-gray-900">{whole ?? '没有记录'}</span>
        <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-900">已记入操作记录</span>
      </span>
    )
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="tracking-wide break-all text-gray-700">{masked}</span>
      {mayReveal && (
        <Button type="link" size="small" onClick={() => void show()} disabled={busy} aria-label={`显示完整的${what}`}>
          {busy ? '正在读取' : '显示'}
        </Button>
      )}
      {failure !== undefined && (
        <span className="text-xs text-red-700" role="alert">
          {failure}
        </span>
      )}
    </span>
  )
}
