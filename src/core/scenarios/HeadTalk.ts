import type { Scenario, ScenarioCard, ScenarioRunItem, ScenarioStage } from '../../../webview/src/protocol'
import { MAX_STAGE_ITEMS, slotsToFill } from '../../../webview/src/scenarios/rules'

/**
 * What the head of a scenario run is told, and how its answers are read. Ported from HeadTalk.kt; the panel's
 * own name is Codeside's. The shape of the run is the panel's (which card, in which order); the judgement is
 * the head's (what to put in a card's slots, whether it is done, what to answer a question). Every message
 * names the JSON object it wants back, and the answer is read forgivingly.
 */

export const HEAD_BRIEFING =
  'You are the main thread of a scenario run in the Codeside panel of VSCode. ' +
  'Nobody is watching this conversation as it is written: it is read afterwards, in a timeline ' +
  'of the run. You do not do the work yourself - each step of the scenario is carried out by a ' +
  'separate Claude Code session in the same project, and you decide what to tell it and whether ' +
  'what came back is what was asked for. Answer every message with one or two sentences for the ' +
  'person, then a fenced json block holding exactly the object that message asks you for.'

export const CARD_BRIEFING =
  'This turn is one step of a scenario being run by the Codeside panel of VSCode. ' +
  'Nobody is sitting in front of this session. Another Claude session is running the ' +
  'scenario: it gave you this task, it reads your answer, and it decides whether the step is ' +
  'done - so finish by saying plainly what you did and what came of it, because that answer is ' +
  'the whole of what it sees. If you need a decision the task does not cover, ask for it: the ' +
  'main thread answers, and it answers quickly. A command you run in the background is not ' +
  'waited for: if you need what it returns, wait for it before you end your turn.'

export const TAKE_OVER_BRIEFING =
  'You are the main thread of a scenario run in the Codeside panel of VSCode, ' +
  'and for now you are finishing the work of one card yourself, because its own session could ' +
  'not. Nobody is watching this conversation as it is written. For this card you have the tools ' +
  'and the trust every card of the run has, within what the briefing allows. When the work is ' +
  'done, or cannot be, end with one or two sentences for the person, then a fenced json block ' +
  'holding exactly the object the message handing you the card asked for.'

export const TAKE_OVER_CARRY_ON = 'Carry on from where you stopped, and end with the object the message handing you this card asked for.'

const AGAIN_CHARS = 600

/** A card's briefing, and for a second go at an item, what the first go ran into. */
export const cardBriefing = (again: string): string => {
  if (!again.trim()) return CARD_BRIEFING
  const reason = again.replace(/"/g, '\u201d').replace(/'/g, '\u2019').split(/\s+/).filter(Boolean).join(' ')
  const cut = reason.length <= AGAIN_CHARS ? reason : `${reason.slice(0, AGAIN_CHARS)}...`
  return (
    `${CARD_BRIEFING} This is a second go at this task: an earlier go did not finish it, and the main ` +
    `thread put it off until the rest of the list was done. What the earlier go ran into: ${cut} - look at ` +
    'what it left behind before you start anything over.'
  )
}

export const NO_OBJECT =
  'Your answer had no json object in it, so the panel has nothing to act on and the run cannot move. ' +
  'Answer again now, with the object the previous message asked for and nothing else.'

const untitled = (title: string): string => title.trim() || 'Untitled'

const stageNames = (stages: ScenarioStage[]): string => stages.map((stage) => `The stage "${untitled(stage.title)}"`).join(' and ')

/** The first message the head reads: what the run is for, how it works, and what was answered before play. */
export const opening = (scenario: Scenario, projectPath: string, inputs: Record<string, string>, total: number): string => {
  const said = scenario.head.briefing.trim()
  const lines: string[] = [
    '# The run you are the main thread of',
    '',
    '## What this run is for',
    '',
    said || '(Nothing was written here. Go by the steps themselves.)',
    '',
    '## How this works',
    '',
    'The round of work is stages, and a stage holds cards. The panel walks that shape itself ' +
      'and hands you exactly one card at a time, in order. You cannot reach the others and ' +
      'you are not meant to: the timeline on the screen is what happens, and a main thread free to ' +
      'reorder it would make that picture a guess. Do not ask for a card you have not been ' +
      "handed, and do not do a card's work yourself - you have no Write and no Edit here.",
  ]
  if (scenario.head.onGiveUp === 'head') {
    lines.push(
      '',
      "One exception, and it is this scenario's choice: a card its own session could not " +
        'finish is handed to you, and then you do its work yourself before the run moves ' +
        'on. You will be told so in as many words when it happens, and not before.',
    )
  }
  lines.push(
    '',
    'For each card you will be asked, in this order:',
    '',
    '1. **What to put in its slots** - from what the cards before it found out.',
    '2. **What to do about a question it stopped on**, if it stops on one.',
    '3. **Whether it is done**, once its turn is over, judged against its definition of done.',
    '',
  )
  const lists = scenario.stages.filter((stage) => stage.each)
  if (lists.length > 0) {
    lines.push(
      `${stageNames(lists)} ${lists.length === 1 ? 'runs' : 'run'} once for each item of a ` +
        'list rather than a set number of times. As such a stage begins, before any of its ' +
        'cards, you will be asked one thing more: the list itself, once. The panel then gives ' +
        'the stage exactly one pass per item and writes each item into its pass, so the ' +
        'person can see how many there are and which one is going.',
      '',
    )
  }
  lines.push(
    'Every message ends by naming the json object it wants back. Answer with one or two ' +
      'sentences first - those are shown to the person in the timeline, so say what you ' +
      'decided and why, not what you are about to do - and then the object in a ```json ' +
      'fence. Nothing else.',
    '',
    '## This run',
    '',
    `- Project folder: ${projectPath}`,
    lists.length === 0
      ? `- Cards to get through: ${total}`
      : `- Cards to get through: ${total} for now, counting one pass of every stage that runs per ` +
          'item - the count grows by its list once you have given it',
    '',
  )
  if (scenario.inputs.length > 0) {
    lines.push(
      'What the person answered before pressing play. These are already written into the ' +
        'card prompts, so this is for your understanding rather than for pasting:',
      '',
      ...scenario.inputs.map((input) => `- ${input.name}: ${inputs[input.name]?.trim() || '(left empty)'}`),
      '',
    )
  }
  return `${lines.join('\n')}\nSay you have read this, and answer with \`{"ready": true}\`.`
}

export interface Handover {
  stage: ScenarioStage
  card: ScenarioCard
  index: number
  total: number
  pass: number
  passes: number
  prompt: string
  retries: number
  handsOver?: boolean
  item?: ScenarioRunItem | null
}

/** A card handed to the head: what its session will be told, and the slots the head fills before it starts. */
export const handover = (h: Handover): string => {
  const slots = slotsToFill(h.stage, h.card)
  const each = h.stage.each
  const item = h.item ?? undefined
  const lines: string[] = [`# Card ${h.index} of ${h.total} - ${untitled(h.card.title)}`, '']
  if (item && item.again) lines.push(`Stage ${h.stage.title}, a second go at item ${item.index} of ${item.count}: ${item.label}.`)
  else if (item) lines.push(`Stage ${h.stage.title}, item ${item.index} of ${item.count}: ${item.label}.`)
  else if (h.passes > 1) lines.push(`Stage ${h.stage.title}, pass ${h.pass} of ${h.passes}.`)
  else lines.push(`Stage ${h.stage.title}.`)
  if (item && item.again) {
    lines.push(
      '',
      'You put this item off after its first go, until the rest of the list was done. What you ' +
        `said then: ${item.again}. Its session is told the same in its own briefing, so tell ` +
        'it only what has changed since.',
    )
  } else if (item && item.index > 1) {
    lines.push(
      '',
      'Every item of the list is a pass of its own, in fresh sessions: the cards of the items ' +
        'before it have already run, and this session remembers nothing of them - tell it what ' +
        'it needs through its slots.',
    )
  } else if (!item && h.passes > 1 && h.pass > 1) {
    lines.push(
      '',
      'This stage is going round again. The cards of an earlier pass have already run; this ' +
        'is a fresh session of the same card, so it remembers nothing of them - tell it ' +
        'what it needs through its slots.',
    )
  }
  lines.push('', '## What its session will be told', '', '```', h.prompt, '```', '')
  if (item && each) lines.push(`\`[[${each.name}]]\` is this pass's item, and the panel has written it in: ${item.value}`, '')
  if (slots.length === 0) {
    lines.push(
      '## Slots',
      '',
      item ? 'There are none for you to fill. Answer with an empty object for `slots`.' : 'This card declares none. Answer with an empty object for `slots`.',
    )
  } else {
    lines.push(
      '## Slots you must fill',
      '',
      'Each appears in the prompt above as `[[name]]` and is replaced by what you give it, ' +
        'exactly as it stands. Give a path, not a sentence about a path.',
      '',
      'Never answer with an empty value. When nothing has happened for a slot yet - a first ' +
        'pass, a stage that found nothing - say that in words, in the language of the card.',
      '',
      ...slots.map((slot) => `- **${slot.name}** - ${slot.description.trim() || '(used in the prompt but never described)'}`),
    )
  }
  lines.push(
    '',
    '## Definition of done',
    '',
    h.card.dod.trim() || '(Nothing written. The turn ending without an error is enough - unless what comes back plainly contradicts the prompt.)',
  )
  if (h.card.after.trim()) lines.push('', '## After the card', '', h.card.after.trim())
  lines.push('', '---', '', `You will be able to send this card back to work at most ${h.retries} time(s) once it has answered.`)
  if (h.handsOver) lines.push('If it still cannot finish, its work comes to you: you will finish it yourself before the run moves on.')
  return `${lines.join('\n')}\nAnswer with \`{"slots": {}}\` - a value for every slot named above, by name.`
}

export interface VerdictAsk {
  card: ScenarioCard
  endings: string[]
  ok: boolean
  nudgesLeft: number
  handsOver?: boolean
  waited?: boolean
  overdue?: boolean
  putOff?: boolean
}

/** The card's turn is over: what it said at every ending, and the verdicts the head may give. */
export const verdictRequest = (v: VerdictAsk): string => {
  const lines: string[] = [v.ok ? "The card's turn is over. This is what it said:" : "The card's turn ended badly. This is what came back:", '']
  const said = v.endings.filter((ending) => ending.trim())
  if (v.waited && v.overdue) {
    lines.push(
      'It ended a turn while helpers it had started in the background were still at work, and ' +
        'their reports set it going again. The panel stopped waiting before all of them had ' +
        'reported: a command one of them had started was still running after half an hour, so ' +
        'its report has not come. What it said at every ending is here, in order, and the last ' +
        'may be the card still waiting rather than its report. Any other ending before the last ' +
        'is one a hook of the project sent it back to work from.',
      '',
    )
  } else if (v.waited) {
    lines.push(
      'It ended a turn while helpers it had started in the background were still at work. Their ' +
        'reports set it going again, and the panel waited until every one of them had reported ' +
        'before asking you, so what it said at every ending is here, in order. Any other ending ' +
        'before the last is one a hook of the project sent it back to work from. Read them ' +
        'together: the last is where it finally stopped, and it usually holds the report.',
      '',
    )
  } else if (said.length > 1) {
    lines.push(
      `It meant to end its turn ${said.length} times. Each time but the last, a hook of the project ` +
        'sent it back to work, so what it said at every ending is here, in order. Read them ' +
        'together: the report is usually the first, and the last is only what it did after the hook.',
      '',
    )
  }
  said.forEach((ending, index) => lines.push(said.length > 1 ? `--- ending ${index + 1} of ${said.length}` : '---', ending))
  if (said.length === 0) lines.push('---', '(it said nothing at all)')
  lines.push('---', '', 'Judge it against its definition of done:', '', v.card.dod.trim() || '(nothing written - the turn ending without an error is enough)')
  if (v.card.after.trim()) lines.push('', 'And do what the card\'s "after the card" line asks, if you can do it by looking:', '', v.card.after.trim())
  lines.push(
    '',
    'Answer with one of these:',
    '',
    '- `{"done": true, "reason": "...", "handoff": "..."}` - it is finished. `handoff` is ' +
      'what the cards after this one need: the path it wrote, the number it found, the decision ' +
      'it took. That is the only thing that travels forward, so write it out rather than ' +
      'referring to it.',
  )
  if (v.nudgesLeft > 0) {
    lines.push(
      '- `{"retry": "..."}` - send it back to work. `retry` is said into the same session, ' +
        'which remembers everything it already did, so say exactly what is missing and do not ' +
        `repeat the task at it. ${v.nudgesLeft} go(es) left.`,
    )
  }
  if (v.putOff) {
    lines.push(
      '- `{"later": "..."}` - it could not get its item done now, for a reason that may pass: a ' +
        'service that would not let it in, something an item later in the list has to finish first. ' +
        'The item gets one more go, in fresh sessions, once the rest of the list is done, and the run ' +
        'goes on meanwhile. `later` is what that go is told about this one: what it ran into, and ' +
        'what it left behind. Once per item - a second go is done or not.',
    )
  }
  if (v.handsOver) {
    lines.push(
      '- `{"done": false, "reason": "..."}` - its session cannot finish it. This scenario hands ' +
        'the work to you next: you will be asked to finish it yourself, with the tools every card ' +
        'has, before the run moves on.',
      '- `{"done": false, "stop": true, "reason": "..."}` - it stopped where the briefing says ' +
        'nobody but a person may go on. The run stops here, and nobody takes the card over.',
    )
    return lines.join('\n')
  }
  lines.push(
    '- `{"done": false, "reason": "..."}` - give up on it. The run stops here, because ' +
      'everything after this card was written on the assumption that it happened.',
  )
  return lines.join('\n')
}

/** A card stopped on a question, and the head decides it. */
export const questionRequest = (title: string, tool: string, detail: string, options: string[]): string =>
  [
    'The card has stopped and is waiting for an answer. Its turn is still open - one answer carries it on.',
    '',
    `It wants: ${title.trim() || tool}`,
    `Tool: ${tool}`,
    ...(options.length > 0 ? [`The answers it offered: ${options.join(' / ')}`] : []),
    '',
    'What it asked with:',
    '```json',
    detail,
    '```',
    '',
    'Decide the way the person who wrote this run would have: the briefing is what they told you, ' +
      'and the card is what they asked for. Refuse what goes past either, and say why - the ' +
      'refusal is read by the card and it will work around it.',
    '',
    'Answer with `{"allow": true|false, "answer": "..."}`.',
  ].join('\n')

/** A pass of a stage that runs while it is worth running has ended. */
export const anotherPassRequest = (stage: ScenarioStage, pass: number, passes: number): string =>
  [
    `Pass ${pass} of the stage "${stage.title}" is finished, and this stage runs again only while it is worth running - up to ${passes} passes.`,
    '',
    'Another pass runs the same cards again in fresh sessions. Ask for one only if there is work ' +
      'left that another pass would actually do; a pass that finds nothing costs a person\'s ' +
      'subscription and their time.',
    '',
    'Answer with `{"again": true|false, "reason": "..."}`.',
  ].join('\n')

/** A stage that runs once per item of a list begins: the head gives the list, once. */
export const listRequest = (
  stage: ScenarioStage,
  each: { name: string; description: string },
  number: number,
  stages: number,
  prompts: { card: ScenarioCard; prompt: string }[],
): string =>
  [
    `# Stage ${number} of ${stages} - ${untitled(stage.title)}: its list`,
    '',
    'This stage runs once for each item of a list, and the list is yours to give - now, once, before ' +
      'any of its cards starts. Each item becomes a pass of its own: its cards run in fresh ' +
      `sessions, with \`[[${each.name}]]\` in their prompts replaced by the item's value. The screen ` +
      'draws one row per item, so give every item that belongs on the list and nothing else, in ' +
      'the order the passes should run.',
    '',
    '## What the list is',
    '',
    each.description.trim() || '(Nothing was written. Go by the cards themselves.)',
    '',
    '## What every pass runs',
    '',
    ...prompts.flatMap(({ card, prompt }) => [`**${untitled(card.title)}**`, '', '```', prompt, '```', '']),
    '---',
    '',
    'An empty list is an answer too: the stage is then skipped and the run goes on past it. A stage ' +
      `takes at most ${MAX_STAGE_ITEMS} items, and a longer list ends the run rather than being cut ` +
      'short - so do not shorten one to fit, and do not pad one either.',
    'Answer with `{"items": [{"label": "...", "value": "..."}]}`. `value` is written into the ' +
      'prompts exactly as it stands - give a link, a path or a name, not a sentence about one. ' +
      '`label` is what the screen calls the item: a few words a person recognises it by.',
  ].join('\n')

/** A card its session could not finish, handed to the head to finish itself. */
export const takeOverRequest = (card: ScenarioCard, prompt: string, why: string, said: string | undefined, transcript: string | undefined): string => {
  const lines = [
    '# You are finishing this card yourself',
    '',
    `The card "${untitled(card.title)}" did not get to its definition of done: ${why.trim() || 'it said nothing about why'}`,
    '',
    'Its session is closed. This scenario hands such a card to you rather than ending the run, so from ' +
      'this message until you answer with the object below, you do its work yourself. For this card ' +
      'only, the rule that the main thread never writes to disk is lifted: you have the tools and the ' +
      'trust every card of this run has, and you edit files, run commands and commit exactly as the ' +
      'card would have.',
    '',
    'Do not start the card over. What it has done so far is on the disk - look at it first (git status, ' +
      'git log, the files it wrote) and carry on from the first thing that is not done.',
  ]
  if (said === undefined) lines.push('What it said last is in the message that asked you for your verdict.')
  else lines.push('', 'What it was saying when it stopped:', '', '---', said.trim() || '(nothing at all)', '---')
  if (transcript) lines.push('', `Its whole conversation, every tool call included, is in ${transcript} - read it if what it did is not clear from the disk.`)
  lines.push(
    '',
    '## What its session was told',
    '',
    '```',
    prompt,
    '```',
    '',
    '## Its definition of done',
    '',
    card.dod.trim() || '(nothing written - the work the prompt asks for being done is enough)',
    '',
    'The briefing still holds. Where it names a stop that is not yours to get past, that stays a stop ' +
      'for you as well: answer that it is not done at once, with the reason, and change nothing.',
    '',
    'Finish within this turn. Whatever you start - a build, a check, a wait for CI - wait for it here ' +
      'with a blocking call rather than in the background: the moment your turn ends, what you said ' +
      'is read as your answer.',
    '',
    'When you are finished, say in one or two sentences what you did, then answer with one of these:',
    '',
    '- `{"done": true, "reason": "...", "handoff": "..."}` - it is finished. `handoff` is what ' +
      'the cards after this one need, written out rather than referred to.',
    '- `{"done": false, "reason": "..."}` - you could not finish it either. The run stops here.',
    '',
    'Once you have answered you are the main thread again: the next card goes to a session of its own, ' +
      'and you no longer do a card\'s work yourself.',
  )
  return lines.join('\n')
}

const told = (said: string[]): string[] => [...said.flatMap((one) => ['---', one]), '---']

/** The person wrote to the head while nothing was asked of it. */
export const toldRequest = (said: string[], situation: string, toCard: boolean): string =>
  [
    '# The person running this scenario has written to you',
    '',
    situation,
    '',
    said.length > 1 ? 'They wrote, in this order:' : 'They wrote:',
    '',
    ...told(said),
    '',
    'This is a conversation, not a question about a card: answer them in a few sentences, and they read ' +
      'your answer in the run\'s timeline as your reply. What they ask of you stands for the rest of the ' +
      'run - the slots you fill, the verdicts you give - until they take it back, so say plainly what ' +
      'you will do differently because of it. You can look at the project to answer them. What you ' +
      'cannot do is reach a card you have not been handed, or change the order of the run; if they ask ' +
      'for that, say so - pausing and stopping the run are their own buttons.',
    '',
    ...(toCard
      ? [
          'If part of it is for the card on the board, you can pass it on: its session reads your words ' +
            'between two of its own steps, as coming from the main thread. Pass on only what the card ' +
            'needs, in the words it needs them in.',
          '',
          'End with `{"toCard": "..."}` holding the words for the card, or `{}` when there is nothing to pass on.',
        ]
      : ['End with `{}`.']),
  ].join('\n')

/** The person wrote while the head was busy: their words lead the next thing it is asked. */
export const withTold = (said: string[], question: string): string =>
  [
    said.length > 1
      ? 'Before the message below: the person running this scenario wrote to you while you were busy, in this order.'
      : 'Before the message below: the person running this scenario wrote to you while you were busy.',
    '',
    ...told(said),
    '',
    'What they ask of you stands for the rest of the run, until they take it back. Answer them in the ' +
      'sentences that go with your answer below - those are what they read in the timeline - and then ' +
      'answer the message below exactly as it asks.',
    '',
    '---',
    '',
    question,
  ].join('\n')

/** The person wrote while the head is finishing a card itself. */
export const toldMidWork = (said: string[]): string =>
  [
    'The person running this scenario has written to you while you are finishing this card:',
    '',
    ...told(said),
    '',
    'Take it into the work, and carry on. When you are finished, end the way the message handing you the ' +
      'card asked for, and say in your sentences what you did about this.',
  ].join('\n')

/** The head's words for the card on the board, passed on. */
export const relayed = (words: string): string =>
  `A word from the main thread, which the person running this scenario asked it to pass on to you:\n\n${words}`

// --- Reading what the head said ------------------------------------------------------------------------------

export interface Reply {
  /** What it said for the person, before the object. */
  words: string
  body?: Record<string, unknown>
}

/** Where the last balanced JSON object of a text stands, strings and escapes respected. */
const lastObject = (text: string): [number, number] | undefined => {
  let depth = 0
  let start = -1
  let last: [number, number] | undefined
  let inString = false
  let escaped = false
  for (let at = 0; at < text.length; at++) {
    const c = text[at]
    if (escaped) escaped = false
    else if (inString && c === '\\') escaped = true
    else if (c === '"') inString = !inString
    else if (inString) continue
    else if (c === '{') {
      if (depth === 0) start = at
      depth += 1
    } else if (c === '}') {
      depth -= 1
      if (depth === 0 && start >= 0) last = [start, at]
      if (depth < 0) depth = 0
    }
  }
  return last
}

const tidy = (words: string): string =>
  words.trim().replace(/```json$/, '').replace(/```JSON$/, '').replace(/```$/, '').trim()

export const readReply = (text: string): Reply => {
  const span = lastObject(text)
  if (!span) return { words: tidy(text) }
  try {
    const body: unknown = JSON.parse(text.slice(span[0], span[1] + 1))
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { words: tidy(text) }
    return { words: tidy(text.slice(0, span[0])), body: body as Record<string, unknown> }
  } catch {
    return { words: tidy(text) }
  }
}

/** Of a turn's endings, the last one holding an object - else all of them read together. */
export const readEndings = (endings: string[]): Reply => {
  const replies = endings.map(readReply)
  for (let index = replies.length - 1; index >= 0; index--) if (replies[index].body) return replies[index]
  return readReply(endings.join('\n\n'))
}

/** A field read forgivingly: a string; a flag from a boolean or its word. */
export const answerText = (body: Record<string, unknown>, name: string): string => {
  const value = body[name]
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

export const answerFlag = (body: Record<string, unknown>, name: string): boolean | undefined => {
  const value = body[name]
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const word = value.toLowerCase()
  return word === 'true' || word === 'yes' ? true : word === 'false' || word === 'no' ? false : undefined
}
