import { describe, expect, it } from 'vitest'
import { type TabFacts, statusSummary } from './StatusSummary'

const tab = (id: string, extra: Partial<TabFacts> = {}): TabFacts => ({ id, title: id, running: false, waiting: 0, ...extra })
const now = new Date(2026, 10, 22, 10, 0).getTime()
const at = (hour: number, minute: number) => new Date(2026, 10, 22, hour, minute).getTime()

describe('statusSummary', () => {
  it('says nothing when nothing goes on', () => {
    expect(statusSummary([tab('a'), tab('b')], [{ name: 'done', going: false, blocked: false }], 'en', now)).toBeUndefined()
  })

  it('counts the work going on, tabs and runs together', () => {
    const summary = statusSummary([tab('a', { running: true }), tab('b')], [{ name: 'Nightly', going: true, blocked: false }], 'en', now)
    expect(summary).toEqual({
      kind: 'running',
      text: '$(sync~spin) Claude: 2 running',
      tooltip: 'a: working\nScenario Nightly: running\n\nClick to open the panel',
    })
  })

  it('puts someone waited on first, and leads the click to that tab', () => {
    const summary = statusSummary(
      [tab('a', { running: true }), tab('b', { running: true, waiting: 2 }), tab('c', { limitUntil: at(14, 32) })],
      [{ name: 'Nightly', going: true, blocked: true }],
      'en',
      now,
    )
    expect(summary).toMatchObject({ kind: 'waiting', text: '$(bell) Claude: 2 waiting for you', focus: 'b' })
    expect(summary?.tooltip.split('\n').slice(0, 4)).toEqual([
      'b: waiting for you',
      'Scenario Nightly: a question waits for you',
      expect.stringMatching(/^c: usage limit, carries on at 0?2:32 PM$/),
      'a: working',
    ])
  })

  it('shows the soonest limit, and forgets one already over', () => {
    const tabs = [tab('a', { limitUntil: at(15, 0) }), tab('b', { limitUntil: at(11, 5) }), tab('c', { limitUntil: at(9, 0) })]
    expect(statusSummary(tabs, [], 'en', now)).toMatchObject({ kind: 'limit', focus: 'b' })
    expect(statusSummary(tabs, [], 'fr', now)?.text).toBe("$(clock) Claude: limite jusqu'à 11:05")
  })

  it('speaks the panel\'s language, and names an untitled tab', () => {
    expect(statusSummary([tab('a', { title: ' ', running: true })], [], 'fr', now)).toEqual({
      kind: 'running',
      text: '$(sync~spin) Claude: 1 en cours',
      tooltip: 'Nouvel onglet: au travail\n\nCliquer pour ouvrir le panneau',
    })
    expect(statusSummary([tab('a', { running: true })], [], 'xx', now)?.text).toBe('$(sync~spin) Claude: 1 running')
  })
})
