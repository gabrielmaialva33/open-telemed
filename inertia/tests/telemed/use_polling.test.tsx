import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TelemedRequestError } from '~/components/telemed/api'
import { usePolling } from '~/hooks/use_polling'

const offline = () => Promise.reject(new TelemedRequestError('Sem conexão', 0))
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe('usePolling', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('never overlaps a slow request with the next round', async () => {
    let finish = () => {}
    const poll = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    renderHook(() => usePolling(poll, true))
    await advance(30_000)
    expect(poll).toHaveBeenCalledTimes(1)
    finish()
    await advance(2000)
    expect(poll).toHaveBeenCalledTimes(2)
  })

  it('hides an isolated failure, warns when it persists and recovers by itself', async () => {
    const poll = vi.fn<() => Promise<unknown>>().mockImplementation(offline)
    const { result } = renderHook(() => usePolling(poll, true))
    await advance(2000)
    expect(result.current).toBe('')
    await advance(2000 + 4000)
    expect(poll).toHaveBeenCalledTimes(3)
    expect(result.current).toBe('Sem conexão')
    poll.mockResolvedValue(undefined)
    await advance(8000)
    expect(result.current).toBe('')
    await advance(2000)
    expect(poll).toHaveBeenCalledTimes(5)
  })

  it('stops when the session has expired', async () => {
    const poll = vi.fn(() => Promise.reject(new TelemedRequestError('Sessão expirada', 401)))
    const { result } = renderHook(() => usePolling(poll, true))
    await advance(60_000)
    expect(poll).toHaveBeenCalledTimes(1)
    expect(result.current).toBe('Sessão expirada')
  })

  it('stops when the consultation ends', async () => {
    const poll = vi.fn(async () => {})
    const { rerender } = renderHook(({ active }) => usePolling(poll, active), {
      initialProps: { active: true },
    })
    await advance(2000)
    rerender({ active: false })
    await advance(10_000)
    expect(poll).toHaveBeenCalledTimes(1)
  })
})
