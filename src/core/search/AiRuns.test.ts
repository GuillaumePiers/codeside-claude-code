import { describe, expect, it } from 'vitest'
import { AiRuns } from './AiRuns'

describe('AiRuns', () => {
  const make = (): { runs: AiRuns<string>; stopped: string[] } => {
    const stopped: string[] = []
    return { runs: new AiRuns<string>((handle) => stopped.push(handle)), stopped }
  }

  it('remembers a cancel before the start, and the run never starts', () => {
    const { runs } = make()
    runs.asked('a-1')
    expect(runs.isCancelled('a-1')).toBe(false)
    expect(runs.cancel('a-1')).toBe(true)
    expect(runs.isCancelled('a-1')).toBe(true)
    expect(runs.finished('a-1')).toBe(true)
    expect(runs.size).toBe(0)
  })

  it('stops the process on a cancel after the start', () => {
    const { runs, stopped } = make()
    runs.asked('a-2')
    runs.started('a-2', 'process')
    expect(runs.cancel('a-2')).toBe(true)
    expect(stopped).toEqual(['process'])
    expect(runs.finished('a-2')).toBe(true)
  })

  it('stops a process arriving after the cancel on arrival', () => {
    const { runs, stopped } = make()
    runs.asked('a-3')
    runs.cancel('a-3')
    runs.started('a-3', 'late')
    expect(stopped).toEqual(['late'])
  })

  it('forgets a run that ends on its own, and its outcome is news', () => {
    const { runs, stopped } = make()
    runs.asked('a-4')
    runs.started('a-4', 'process')
    expect(runs.finished('a-4')).toBe(false)
    expect(runs.size).toBe(0)
    expect(stopped).toEqual([])
  })

  it('does nothing for a cancel nobody asked for', () => {
    const { runs } = make()
    expect(runs.cancel('a-5')).toBe(false)
    expect(runs.size).toBe(0)
  })

  it('stops every run when the panel goes', () => {
    const { runs, stopped } = make()
    runs.asked('a')
    runs.started('a', 'one')
    runs.asked('b')
    runs.stopAll()
    expect(stopped).toEqual(['one'])
    expect(runs.size).toBe(0)
  })
})
