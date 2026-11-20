import { describe, expect, it } from 'vitest'
import { DebugTrail, debugReport } from './Feedback'

const at = new Date('2026-11-20T10:00:00.000Z')

describe('DebugTrail', () => {
  it('keeps the last lines of each tab, stamped and cut short', () => {
    const trail = new DebugTrail(() => at)
    for (let i = 0; i < 50; i++) trail.note('a', `line ${i}`)
    trail.note('b', `${'x'.repeat(400)}\n\nsecond`)

    expect(trail.lines('a')).toHaveLength(40)
    expect(trail.lines('a')[0]).toBe('2026-11-20T10:00:00.000Z line 10')
    expect(trail.lines('b')).toEqual([`2026-11-20T10:00:00.000Z ${'x'.repeat(300)}…`, '2026-11-20T10:00:00.000Z second'])
  })

  it('forgets a closed tab', () => {
    const trail = new DebugTrail(() => at)
    trail.note('a', 'started')
    trail.forget('a')
    expect(trail.lines('a')).toEqual([])
  })
})

describe('debugReport', () => {
  it('says the versions, the tab and what its process did', () => {
    const text = debugReport({
      extensionVersion: '0.3.0',
      editor: 'Code 1.99.0',
      cliVersion: '2.0.0 (Claude Code)',
      generatedAt: at,
      tab: { id: 't1', conversationId: 'c1', model: 'opus', effort: 'high', mode: 'plan', fast: true, forked: false, status: 'idle', processAlive: true, queued: 2 },
      trail: ['2026-11-20T10:00:00.000Z started'],
    })
    expect(text).toContain('Generated: 2026-11-20T10:00:00.000Z')
    expect(text).toContain('Codeside: 0.3.0')
    expect(text).toContain('Claude Code CLI: 2.0.0 (Claude Code)')
    expect(text).toContain('Model: opus · effort: high · mode: plan · fast')
    expect(text).toContain('Status: idle · process: running · queued: 2')
    expect(text.endsWith('CLI process:\n2026-11-20T10:00:00.000Z started')).toBe(true)
  })

  it('still answers for a tab that is not open, or a CLI that did not say its version', () => {
    const text = debugReport({ extensionVersion: '0.3.0', editor: '', cliVersion: '', generatedAt: at, trail: [] })
    expect(text).toContain('Claude Code CLI: (none)')
    expect(text).toContain('Tab: (not open)')
    expect(text).toContain('(nothing recorded)')
  })
})
