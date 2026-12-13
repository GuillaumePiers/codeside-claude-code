import { describe, expect, it } from 'vitest'
import { authorBody, atTheFloor, catalogue, errorIn, parseScenario, withInputBrackets, writeScenario } from './ScenarioAuthor'

const answer = {
  name: 'Nightly review',
  briefing: 'Review and fix.',
  permissionMode: 'bypassPermissions',
  onQuestion: 'stop',
  retries: 12,
  onGiveUp: 'whatever',
  inputs: [{ name: 'ticket', label: 'Ticket', required: true }, { name: 'not ok', label: 'x' }],
  stages: [
    { title: 'Review', repeat: 40, untilDone: true, cards: [{ title: 'Look', prompt: 'Review [[ticket]] and note [[notes]].', slots: [{ name: 'notes', description: 'what to note' }], dod: 'listed', after: '' }] },
    { title: 'Per finding', repeat: 4, untilDone: true, each: { name: 'finding', description: 'one finding' }, cards: [{ title: 'Fix', prompt: 'Fix [[finding]].', slots: [{ name: 'finding', description: 'dup' }] }] },
    { title: 'Nothing', cards: [{ title: 'Blank', prompt: '   ' }] },
  ],
}

describe('ScenarioAuthor', () => {
  it('raises Haiku and a low effort to the floor, and keeps what is above it', () => {
    expect(atTheFloor('haiku', 'low')).toEqual({ model: 'sonnet', effort: 'xhigh' })
    expect(atTheFloor('opus', 'max')).toEqual({ model: 'opus', effort: 'max' })
  })

  it('reads a scenario out of the envelope, held to the limits and with careful defaults', () => {
    const output = `${JSON.stringify({ type: 'system' })}\n${JSON.stringify({ type: 'result', is_error: false, result: `Sure:\n${JSON.stringify(answer)}` })}`
    const scenario = parseScenario(output, 'project', 5)!
    expect(scenario).toMatchObject({ id: '', name: 'Nightly review', createdAt: 5, scope: 'project' })
    expect(scenario.head).toMatchObject({ permissionMode: 'bypassPermissions', onQuestion: 'stop', retries: 5, onGiveUp: 'stop' })
    expect(scenario.inputs.map((i) => i.name)).toEqual(['ticket'])
    expect(scenario.stages).toHaveLength(2)
    const [review, each] = scenario.stages
    expect(review).toMatchObject({ repeat: 10, untilDone: true })
    expect(review.cards[0].prompt).toBe('Review {{ticket}} and note [[notes]].')
    expect(each).toMatchObject({ repeat: 1, untilDone: false, each: { name: 'finding' } })
    expect(each.cards[0].slots).toEqual([])
    expect(each.cards[0].prompt).toBe('Fix [[finding]].')
    expect(new Set([review.id, review.cards[0].id, each.id]).size).toBe(3)
  })

  it('reads a bare answer, and none from an error or from words without a scenario', () => {
    expect(parseScenario(JSON.stringify(answer), 'user')?.scope).toBe('user')
    const refused = JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in' })
    expect(parseScenario(refused, 'project')).toBeUndefined()
    expect(errorIn(refused)).toBe('Not logged in')
    expect(parseScenario(JSON.stringify({ type: 'result', is_error: false, result: 'no idea' }), 'project')).toBeUndefined()
    expect(parseScenario('{"name":"x","stages":[]}', 'project')).toBeUndefined()
  })

  it('turns a [[name]] of the form into {{name}} only when no slot has that name', () => {
    expect(withInputBrackets('[[a]] [[ b ]] [[c]]', new Set(['a', 'b', 'c']), new Set(['c']))).toBe('{{a}} {{b}} [[c]]')
  })

  it('tells the writer which door each skill is called through, and puts the description last', () => {
    const skills = new Map([
      ['both', { description: 'Does  it', argumentHint: '[path]', modelInvocable: true, userInvocable: true, file: '/s/both/SKILL.md' }],
      ['person', { description: '', argumentHint: '', modelInvocable: false, userInvocable: true, file: '' }],
      ['model', { description: '', argumentHint: '', modelInvocable: true, userInvocable: false, file: '' }],
    ])
    const listed = catalogue(skills)
    expect(listed).toContain('- /both - MODEL MAY CALL - arguments: [path] - Does it - file: /s/both/SKILL.md')
    expect(listed).toContain('- /person - PERSON ONLY')
    expect(listed).toContain('- /model - NOT A SLASH COMMAND')
    expect(catalogue(new Map())).toContain('nothing. Write the work out in words.')
    const body = authorBody('  review it  ', skills)
    expect(body.endsWith('<<<DESCRIPTION\nreview it\nDESCRIPTION>>>\n')).toBe(true)
    expect(body).toContain('so that a panel can walk it later')
  })

  it('says an empty description as a code the panel words, without starting anything', async () => {
    const errors: string[] = []
    const fail = (): never => { throw new Error('nothing should start') }
    await writeScenario({
      executable: 'claude', cwd: '', description: ' ', scope: 'project', model: '', effort: '', skills: new Map(), readable: [],
      onStarted: fail, onError: (e) => errors.push(e), onResult: fail,
    })
    expect(errors).toEqual(['CODESIDE|scenarioDraftEmpty'])
  })
})
