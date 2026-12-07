import { describe, expect, it } from 'vitest'
import { RETURN_STOP_MS, returnStatus, shouldPoll } from './return-status.ts'

const opened = Date.parse('2026-12-07T05:40:30Z')

describe('returnStatus', () => {
  it('reports received for this checkout even after the slow notice', () => {
    expect(returnStatus(true, false)).toBe('received')
    expect(returnStatus(true, true)).toBe('received')
  })

  it('turns slow instead of waiting forever', () => {
    expect(returnStatus(false, false)).toBe('checking')
    expect(returnStatus(false, true)).toBe('slow')
  })

  it('stops polling at the deadline even after the tab slept past it', () => {
    expect(shouldPoll(opened, opened + RETURN_STOP_MS - 1)).toBe(true)
    expect(shouldPoll(opened, opened + RETURN_STOP_MS)).toBe(false)
    expect(shouldPoll(opened, opened + RETURN_STOP_MS + 60_000)).toBe(false)
  })
})
