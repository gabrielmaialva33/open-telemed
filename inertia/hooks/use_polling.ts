import { useEffect, useRef, useState } from 'react'

const MAX_DELAY_MS = 15_000
/** One lost request is normal on mobile networks; warn only when it keeps failing. */
const FAILURES_BEFORE_WARNING = 3

/**
 * Repeats `poll` while `active`. The next round starts only after the previous one settles, slows
 * down while it fails and recovers by itself. Returns a message while the connection is failing.
 * A 4xx answer other than 408/429 will not fix itself (expired session), so it stops the polling.
 */
export function usePolling(poll: () => Promise<unknown>, active: boolean, intervalMs = 2000) {
  const [warning, setWarning] = useState('')
  const latest = useRef(poll)
  latest.current = poll
  useEffect(() => {
    if (!active) return
    let stopped = false
    let failures = 0
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      const delay = Math.max(intervalMs, Math.min(intervalMs * 2 ** (failures - 1), MAX_DELAY_MS))
      timer = setTimeout(run, delay)
    }
    const run = async () => {
      try {
        await latest.current()
        if (stopped) return
        failures = 0
        setWarning('')
      } catch (error) {
        if (stopped) return
        failures++
        const { message, status = 0 } = error as Error & { status?: number }
        const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429
        if (permanent || failures >= FAILURES_BEFORE_WARNING) setWarning(message)
        if (permanent) return
      }
      schedule()
    }
    schedule()
    return () => {
      stopped = true
      clearTimeout(timer)
      setWarning('')
    }
  }, [active, intervalMs])
  return warning
}
