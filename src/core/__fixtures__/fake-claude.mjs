#!/usr/bin/env node
// A stand-in for the `claude` CLI in src/core tests: just enough of its subcommands and of the
// stream-json conversation for the hub to be driven end to end without the network.
//
// FAKE_CLAUDE_ARGS: a file each run's arguments are appended to, one JSON array per line.
// FAKE_CLAUDE_FAIL: a subcommand ("plugin list", "auth status"...) that exits 1 with a message on stderr.
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'

const args = process.argv.slice(2)
if (process.env.FAKE_CLAUDE_ARGS) fs.appendFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(args) + '\n')

// While an event is being written in two halves, every other line waits: the real CLI writes whole lines.
let held
let echoes = Promise.resolve()
const out = (value) => {
  const line = (typeof value === 'string' ? value : JSON.stringify(value)) + '\n'
  if (held) held.push(line)
  else process.stdout.write(line)
}
const words = args.filter((arg) => !arg.startsWith('-')).join(' ')

if (process.env.FAKE_CLAUDE_FAIL && words.startsWith(process.env.FAKE_CLAUDE_FAIL)) {
  process.stderr.write(`fake failure: ${words}\n`)
  process.exit(1)
}

if (args[0] === '--help') {
  out('Usage: claude [options]\n  --setting-sources <sources>  Comma-separated list\n  --allow-dangerously-skip-permissions  Enable bypass\n  --tools <tools...>  Built-in tools\n  --append-system-prompt <prompt>  Append a system prompt\n  --prompt-suggestions [value]  Enable prompt suggestions')
  process.exit(0)
}

if (args[0] === '--version') {
  out('9.8.7 (Claude Code)')
  process.exit(0)
}

// Accounts: CLAUDE_SECURESTORAGE_CONFIG_DIR names the drawer the credential is filed in; empty or unset is
// the CLI's own one (a `default-signed-out` mark in CLAUDE_CONFIG_DIR signs it out). The address `auth status`
// prints is the shared file's - always the default one's, as the real CLI's can be wrong.
const drawer = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
const configDir = process.env.CLAUDE_CONFIG_DIR ?? ''
const defaultOut = () => fs.existsSync(`${process.env.FAKE_CLAUDE_HOME ?? configDir}/default-signed-out`)
const credential = () => {
  if (!drawer) return defaultOut() ? undefined : { email: 'someone@example.com', org: 'org-1', plan: 'pro' }
  try {
    return JSON.parse(fs.readFileSync(`${drawer}/.credentials.json`, 'utf8'))
  } catch {
    return undefined
  }
}
if (args[0] === 'auth' && args[1] === 'status') {
  const held = credential()
  out({
    loggedIn: Boolean(held),
    authMethod: held ? 'claude.ai' : 'none',
    projectsDirectory: `${process.env.FAKE_CLAUDE_HOME ?? configDir}/projects`,
    ...(held ? { email: 'someone@example.com', subscriptionType: held.plan } : {}),
  })
  process.exit(0)
}
if (args[0] === 'auth' && args[1] === 'login') {
  if (drawer) {
    const [email, org, plan] = (process.env.FAKE_LOGIN_AS ?? 'second@example.com|org-2|max').split('|')
    fs.writeFileSync(`${drawer}/.credentials.json`, JSON.stringify({ email, org, plan }))
  } else fs.rmSync(`${configDir}/default-signed-out`, { force: true })
  process.exit(0)
}
if (args[0] === 'auth' && args[1] === 'logout') {
  if (drawer) fs.rmSync(`${drawer}/.credentials.json`, { force: true })
  else fs.writeFileSync(`${configDir}/default-signed-out`, '')
  process.exit(0)
}

if (args[0] === 'plugin' && args[1] === 'list') {
  out({
    installed: [
      { id: 'tidy@market', version: '1.2.0', scope: 'user', enabled: true, installPath: '/tmp/x', projectEnabled: false },
      { id: 'quiet@market', version: '0.1.0', scope: 'project', enabled: false },
    ],
    available: [
      { pluginId: 'fresh@market', name: 'fresh', description: 'A fresh one.', marketplaceName: 'market', version: '2.0.0' },
      { pluginId: 'unknown@elsewhere', name: 'unknown', description: '', marketplaceName: 'elsewhere' },
    ],
  })
  process.exit(0)
}

if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
  out([
    { name: 'market', source: 'github', repo: 'owner/market', installLocation: '/tmp/m' },
    { name: 'elsewhere', source: 'git', url: 'https://example.com/elsewhere.git' },
    { name: 'local', source: 'directory', path: '/home/me/local-market' },
  ])
  process.exit(0)
}

if (args[0] === 'mcp' && (args[1] === 'add' || args[1] === 'remove')) {
  if (args.includes('broken')) {
    process.stderr.write('No such server: broken\n')
    process.exit(1)
  }
  out(`${args[1] === 'add' ? 'Added' : 'Removed'} MCP server ${args.at(args[1] === 'add' ? -2 : -1)}`)
  process.exit(0)
}

// A one-off `-p` run: `/config` and its changes, or a rewrite of a draft.
if (args[0] === '-p') {
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => (input += chunk))
  process.stdin.on('end', () => {
    const line = input.trim()
    if (line === '/config') {
      out('Usage: /config key=value [key=value ...]\n  autoCompact=true|false\n  language=<value>\n  editor=normal|vim\n  brandNew=a|b')
    } else if (line.startsWith('/config ')) {
      const [key, value] = line.slice(8).split('=')
      const names = { autoCompact: 'autoCompactEnabled', editor: 'editorMode' }
      const file = `${process.env.CLAUDE_CONFIG_DIR}/.claude.json`
      let config = {}
      try {
        config = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {}
      if (names[key]) config[names[key]] = value === 'true' ? true : value === 'false' ? false : value
      fs.writeFileSync(file, JSON.stringify(config))
      out(`Set ${key} to ${value}`)
    } else if (input.includes('<<<DESCRIPTION\n')) {
      // A scenario written from a description: the model, the effort and whether it was told about the skills, echoed in the name.
      const description = input.split('<<<DESCRIPTION\n')[1]?.split('\nDESCRIPTION>>>')[0] ?? ''
      if (description.includes('hang')) {
        setInterval(() => {}, 1_000)
        return
      }
      if (description.includes('refuse')) {
        out({ type: 'result', is_error: true, result: 'Not logged in' })
        process.exit(0)
      }
      const given = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : 'none')
      const model = given('--model')
      const effort = given('--effort')
      const scenario = {
        name: `${description} (${model}/${effort}${input.includes('- /fake-skill - PERSON ONLY') ? '/skills' : ''})`,
        briefing: 'Do it well.',
        permissionMode: 'acceptEdits',
        onQuestion: 'nonsense',
        retries: 99,
        inputs: [{ name: 'ticket', label: 'Ticket', required: true }, { name: 'bad name', label: 'Bad' }],
        stages: [
          { title: 'Work', repeat: 3, untilDone: true, cards: [{ title: 'Do', prompt: 'Work on [[ticket]] with [[plan]].', slots: [{ name: 'plan', description: 'the plan' }], dod: 'done', after: '' }] },
          { title: 'Empty', cards: [] },
        ],
      }
      out({ type: 'result', is_error: false, result: `Here it is:\n${JSON.stringify(scenario)}` })
    } else if (args.includes('Grep')) {
      // The model's search, inside the corpus: steps, then the hits whose text holds the request.
      const request = input.split('<<<REQUEST\n')[1]?.split('\nREQUEST>>>')[0] ?? ''
      out({ type: 'system', subtype: 'init' })
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${process.cwd()}/sessions.txt` } }] } })
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: request } }] } })
      // Stays until killed: with nothing left to wait on, Node would end the run on the top-level await below.
      if (request.includes('hang')) {
        setInterval(() => {}, 1_000)
        return
      }
      if (request.includes('refuse')) {
        out({ type: 'result', is_error: true, result: 'Not logged in' })
        process.exit(0)
      }
      const hits = []
      for (const name of fs.readdirSync(process.cwd())) {
        if (!name.endsWith('.txt') || name === 'sessions.txt') continue
        const id = name.slice(0, -4)
        out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${process.cwd()}/${name}` } }] } })
        for (const part of fs.readFileSync(name, 'utf8').split('\n## ').slice(1)) {
          const [header, ...body] = part.split('\n')
          if (body.join('\n').includes(request)) hits.push({ conversationId: id, uuid: header.split(' ')[0], reason: 'it says so' })
        }
      }
      hits.push({ conversationId: 'invented', uuid: 'made-up', reason: 'never there' })
      out({ type: 'result', is_error: false, result: `Here:\n\`\`\`json\n${JSON.stringify({ hits })}\n\`\`\`` })
    } else if (args.includes('--tools')) {
      out(`Improved: ${line.split('<<<DRAFT\n')[1]?.split('\nDRAFT>>>')[0] ?? ''} (${args.includes('--system-prompt') ? 'system' : 'bare'})`)
    }
    process.exit(0)
  })
} else if (args[0] === 'plugin') {
  out(`✔ Done: ${args.slice(1).join(' ')}`)
  process.exit(0)
}

// A `-p` run answers from its stdin handler above and never reaches the conversation below.
if (args[0] === '-p') await new Promise(() => {})

if (!args.includes('--print')) {
  process.stderr.write(`fake claude does not know: ${args.join(' ')}\n`)
  process.exit(2)
}

// The conversation: one JSON object per line on stdin, events back on stdout. A fork is a new one.
const session = args.includes('--fork-session') ? 'fake-fork-1' : 'fake-session-1'
const asides = new Map()
/** The person's messages so far, by uuid - what a rewind may cut back to. */
const said = []
/** Messages the file copies were kept for: they survive a cut of the conversation. */
const checkpoints = new Set()
let slowTurn
// A scenario run's sessions: the head and its cards, told apart by the briefing appended to their prompt.
const appended = args.includes('--append-system-prompt') ? args[args.indexOf('--append-system-prompt') + 1] : ''
const role = appended.includes('main thread of a scenario run') ? 'head' : appended.includes('one step of a scenario') ? 'card' : ''
let spent = 0
let headMode = ''
let retried = false
let putOffOnce = false
let limitedOnce = false
let hanging = false
let slowCard
// SLOW-RESUME: the interrupt of a hanging turn closes it late, and the turn after it answers late too.
let slowResume = false
let slowNext = false
const reply = (text) => {
  spent += 0.01
  out({ type: 'assistant', message: { role: 'assistant', id: `msg-${spent}`, content: [{ type: 'text', text }] } })
  out({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: spent, usage: { input_tokens: 10, output_tokens: 5 }, session_id: `${role}-${process.pid}` })
}
const json = (words, body) => reply(`${words}\n\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\``)
const ask = (request, then) => {
  waiting = then
  out({ type: 'control_request', request_id: `req-${Math.round(spent * 1000)}-${request.tool_name}`, request: { subtype: 'can_use_tool', ...request } })
}
const scenarioTurn = (text) => {
  if (role === 'head') {
    if (text.includes('Say you have read this')) {
      const first = headMode === ''
      headMode = ['SILENT-HEAD', 'NO-OBJECT', 'TRY-WRITE', 'SLOW-HEAD'].find((mark) => text.includes(mark)) ?? 'plain'
      if (headMode === 'SILENT-HEAD') return
      // Answers the opening only when it is put a second time - after a pause, say.
      if (headMode === 'SLOW-HEAD' && first) {
        hanging = true
        return
      }
      if (headMode === 'NO-OBJECT') return reply('I read it, and say so without an object.')
      if (headMode === 'TRY-WRITE') {
        return ask({ tool_name: 'Write', tool_use_id: 'w1', input: { file_path: 'x.txt', content: 'x' } }, (first) =>
          ask({ tool_name: 'Bash', tool_use_id: 'b1', input: { command: 'git status' } }, (second) =>
            json(`fence: ${first.behavior},${second.behavior}`, { ready: true })))
      }
      return json('Ready.', { ready: true })
    }
    if (text.includes('had no json object')) return headMode === 'NO-OBJECT' ? reply('Still no object.') : json('Ready.', { ready: true })
    if (text.includes('Answer with `{"slots": {}}`')) {
      const names = [...text.matchAll(/^- \*\*([\w-]+)\*\* - /gm)].map((m) => m[1])
      return json('Filled.', { slots: Object.fromEntries(names.map((name) => [name, `value of ${name}`])) })
    }
    if (text.includes('Answer with `{"items"')) {
      if (text.includes('EMPTY-LIST')) return json('Nothing to list.', { items: [] })
      if (text.includes('LONG-LIST')) return json('Many.', { items: Array.from({ length: 51 }, (_, i) => ({ label: `f${i}`, value: `f${i}.ts` })) })
      return json('Two files.', { items: [{ label: 'First file', value: 'a.ts' }, { label: 'Second file', value: 'b.ts' }] })
    }
    if (text.includes('# You are finishing this card yourself')) return json('I finished it myself.', { done: true, reason: 'done', handoff: 'finished by the head' })
    if (text.includes('# The person running this scenario has written to you')) {
      return text.includes('PASS-ON') ? json('Passing it on.', { toCard: 'hurry up' }) : json('Noted.', {})
    }
    if (text.includes('Judge it against its definition of done')) {
      if (text.includes('LATER-ONCE') && text.includes('`{"later"') && !putOffOnce) {
        putOffOnce = true
        return json('Later.', { later: 'the service was down' })
      }
      if (text.includes('please retry') && !retried) {
        retried = true
        return json('Not yet.', { retry: 'do the rest' })
      }
      if (text.includes('CANNOT')) return json('It could not.', { done: false, reason: 'it could not' })
      return json('Done.', { done: true, reason: 'it did it', handoff: 'the result' })
    }
    if (text.includes('The card has stopped and is waiting for an answer')) {
      return text.includes('rm -rf') ? json('No.', { allow: false, answer: 'not that' }) : json('Red it is.', { allow: true, answer: 'Red' })
    }
    if (text.includes('Answer with `{"again"')) return json('Enough.', { again: false, reason: 'nothing left' })
    return reply('?')
  }
  if (text.includes('ASK-ME')) {
    const question = { question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false }
    return ask({ tool_name: 'AskUserQuestion', tool_use_id: 'q1', input: { questions: [question] } }, (answer) =>
      reply(`answered: ${JSON.stringify(answer.updatedInput?.answers ?? answer.message ?? null)}`))
  }
  if (text.includes('RUN-CMD')) {
    return ask({ tool_name: 'Bash', tool_use_id: 'c1', input: { command: 'rm -rf build' } }, (answer) => reply(`bash: ${answer.behavior}`))
  }
  if (text.includes('HANG')) {
    hanging = true
    slowResume = text.includes('SLOW-RESUME')
    return
  }
  if (text.startsWith('A word from the main thread')) return reply(`relayed: ${text.split('\n\n')[1]}`)
  if (text.includes('HELPERS')) {
    out({ type: 'system', subtype: 'task_started', task_id: 't1', task_type: 'local_agent', description: 'a helper' })
    reply('started a helper')
    setTimeout(() => {
      out({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' })
      reply('the helper reported: all fine')
    }, 150)
    return
  }
  if (text.includes('LIMIT-ONCE') && !limitedOnce) {
    limitedOnce = true
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } })
    out({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null, message: { role: 'assistant', id: 'limit', content: [{ type: 'text', text: "You've hit your limit" }] } })
    out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: `${role}-${process.pid}` })
    return
  }
  const account = process.env.FAKE_ACCOUNT ? ` [${process.env.FAKE_ACCOUNT}]` : ''
  if (text.includes('SLOW-CARD')) {
    slowCard = setTimeout(() => {
      slowCard = undefined
      reply(`did: ${text.split('\n')[0]}${account}`)
    }, 400)
    return
  }
  if (text === 'do the rest') return reply('did the rest')
  if (slowNext) {
    slowNext = false
    setTimeout(() => reply(`did: ${text.split('\n')[0]}${account}`), 300)
    return
  }
  return reply(`did: ${text.split('\n')[0]}${account}`)
}
let stubborn = false
let waiting
const lines = readline.createInterface({ input: process.stdin })
// The end of the input is the end of the conversation, as for the real CLI.
lines.on('close', () => process.exit(0))
lines.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.type === 'control_request') {
    const subtype = message.request.subtype
    if (process.env.FAKE_CLAUDE_ARGS) fs.appendFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(['control', subtype, message.request]) + '\n')
    if (subtype === 'get_usage') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: {
            // Each account's own figures; a drawer with nothing in it has none to give.
            rate_limits: !credential()
              ? null
              : credential().email === 'someone@example.com'
                ? { five_hour: { utilization: 42.7, resets_at: '2026-11-20T00:00:00Z' }, seven_day: null }
                : { five_hour: { utilization: 77, resets_at: '2026-11-20T01:00:00Z' }, seven_day: { utilization: 12, resets_at: '2026-11-25T00:00:00Z' } },
            session: { model_usage: { m: { contextWindow: 200000 } } },
          },
        },
      })
    } else if (subtype === 'rewind_files') {
      const tracked = process.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING === '1'
      const known = checkpoints.has(message.request.user_message_id)
      const response = !tracked
        ? { canRewind: false, error: 'File rewinding is not enabled for this session' }
        : !known
          ? { canRewind: false, error: 'No file checkpoint found for this message' }
          : message.request.dry_run
            ? { canRewind: true, filesChanged: [`${process.cwd()}/src/a.ts`, '/elsewhere/b.ts'], insertions: 3, deletions: 1 }
            : { canRewind: true }
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
    } else if (subtype === 'rewind_conversation') {
      const at = said.findIndex((m) => m.uuid === message.request.target_message_uuid)
      let response
      if (at < 0) response = { rewound: false, reason: 'target_not_found', error: 'no such message' }
      else if (slowTurn && !message.request.interrupt_if_running) response = { rewound: false, reason: 'turn_running', error: 'busy' }
      else {
        // Stopped and cut in the same breath: no result ever comes for that turn.
        if (slowTurn) clearTimeout(slowTurn)
        slowTurn = undefined
        response = { rewound: true, prefillText: said[at].text }
        said.splice(at)
      }
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
    } else if (subtype === 'mcp_status') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: {
            mcpServers: [
              { name: 'files', status: 'connected', scope: 'project', config: { type: 'stdio', command: 'npx', args: ['files-server', '--root', '.'] } },
              { name: 'docs', status: 'needs-auth', scope: 'user', config: { type: 'http', url: 'https://docs.example/mcp' }, error: 'Sign in' },
            ],
          },
        },
      })
    } else if (subtype === 'mcp_reconnect' || subtype === 'stop_task') {
      const ok = message.request.serverName !== 'broken' && message.request.task_id !== 'gone'
      out({ type: 'control_response', response: ok ? { subtype: 'success', request_id: message.request_id, response: {} } : { subtype: 'error', request_id: message.request_id, error: 'not there' } })
    } else if (subtype === 'mcp_authenticate') {
      const url = message.request.serverName === 'docs' ? 'https://docs.example/oauth' : ''
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { authUrl: url } } })
    } else if (subtype === 'list_models') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: message.request_id,
          response: {
            models: [
              { value: 'default', resolvedModel: 'claude-x-5', displayName: 'Default', description: 'Best', supportsFastMode: true },
              { value: 'haiku', resolvedModel: 'claude-haiku-5', displayName: 'Haiku', description: 'Fast', disabled: true },
            ],
            safeMode: args.includes('--safe-mode'),
          },
        },
      })
    } else if (subtype === 'interrupt' && (hanging || slowCard)) {
      // A scenario card cut short, as the CLI closes an interrupted turn.
      hanging = false
      clearTimeout(slowCard)
      slowCard = undefined
      const close = () => {
        out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
        out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: `${role}-${process.pid}` })
      }
      if (slowResume) {
        slowResume = false
        slowNext = true
        setTimeout(close, 100)
      } else close()
    } else if (subtype === 'interrupt' && slowTurn && !stubborn) {
      // A slow turn stops as the CLI stops one; a stubborn one, or nothing under way, gets no answer.
      clearTimeout(slowTurn)
      slowTurn = undefined
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
      out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
      out({ type: 'result', subtype: 'error_during_execution', session_id: session })
    } else if (subtype === 'initialize') {
      // The profile is fetched with the credential in use and written into this config directory's file.
      const held = credential()
      if (held) fs.writeFileSync(`${configDir}/.claude.json`, JSON.stringify({ oauthAccount: { emailAddress: held.email, organizationUuid: held.org, organizationName: held.org } }))
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
    } else if (subtype === 'get_context_usage') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { totalTokens: 1234, maxTokens: 200000 } } })
    } else if (subtype === 'apply_flag_settings') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
    } else if (subtype === 'side_question') {
      const question = message.request.question
      out({ type: 'system', subtype: 'control_request_progress', request_id: message.request_id, status: 'started' })
      const answer = () => {
        asides.delete(message.request_id)
        out({
          type: 'control_response',
          response: question.includes('refuse')
            ? { subtype: 'error', request_id: message.request_id, error: 'no thanks' }
            : {
                subtype: 'success',
                request_id: message.request_id,
                response: { response: `aside: ${question} (${message.request.history.length} before)`, synthetic: question.includes('synthetic') },
              },
        })
      }
      // A slow one waits to be cancelled.
      if (question.includes('slow')) asides.set(message.request_id, answer)
      else answer()
    } else if (subtype === 'set_model') {
      const ok = message.request.model !== 'refused-model'
      out({
        type: 'control_response',
        response: ok
          ? { subtype: 'success', request_id: message.request_id, response: {} }
          : { subtype: 'error', request_id: message.request_id, error: 'no such model' },
      })
    }
    // Anything else (interrupt, set_permission_mode...) goes unanswered, as a silent CLI would.
    return
  }
  if (message.type === 'control_cancel_request') {
    if (asides.delete(message.request_id)) {
      out({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'Side question cancelled' } })
    }
    return
  }
  if (message.type === 'control_response') {
    if (message.response.subtype === 'error') {
      out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `refused: ${message.response.error}` }] } })
      out({ type: 'result', subtype: 'success', session_id: session })
      return
    }
    const answer = message.response.response
    const resume = waiting
    waiting = undefined
    resume?.(answer)
    return
  }
  if (message.type !== 'user') return

  const text = message.message.content.map((block) => block.text ?? '').join('\n')
  said.push({ uuid: message.uuid, text })
  checkpoints.add(message.uuid)
  out({ type: 'system', subtype: 'init', session_id: role ? `${role}-${process.pid}` : session, model: 'fake-model', fake_account: credential()?.email ?? 'nobody' })
  if (role) return scenarioTurn(text)
  const finish = (reply) => {
    out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } })
    out({ type: 'result', subtype: 'success', session_id: session })
  }
  if (text.startsWith('BASH-WRITE ')) {
    // A file changed the way Bash changes one: no edit call says so.
    const [, name, ...words] = text.split(' ')
    fs.mkdirSync(path.dirname(path.resolve(name)), { recursive: true })
    fs.writeFileSync(path.resolve(name), `${words.join(' ')}\n`)
    finish('written')
    return
  }
  if (text.includes('ask permission')) {
    waiting = (answer) =>
      finish(`permission: ${answer.behavior}${answer.message ? ` (${answer.message})` : ''}${answer.updatedPermissions ? ' remembered' : ''}`)
    out({
      type: 'control_request',
      request_id: 'perm-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tool-1',
        input: { command: 'ls -la' },
        decision_reason: '\u001b[1mneeds\u001b[0m approval',
        ...(text.includes('nothing to remember')
          ? {}
          : { permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'localSettings' }] }),
        ...(text.includes('unrememberable') ? { suppress_always_allow_rule: true } : {}),
      },
    })
    return
  }
  if (text.includes('mods')) {
    // What a mod says while it loads and runs, as CLI 2.1.293 writes it, then a question the mod asks.
    out({ type: 'system', subtype: 'init', session_id: session, slash_commands: ['compact', 'review'] })
    out({ type: 'system', subtype: 'ui_invalidate', event: 'ui.render' })
    out({ type: 'system', subtype: 'ui_status', plugin: 'probe', text: '3 passing' })
    out({ type: 'system', subtype: 'ui_panes', panes: [{ id: 'blast', title: 'Blast Radius', plugin: 'blast' }] })
    out({ type: 'system', subtype: 'ui_toast', plugin: 'probe', text: 'done', timeout_ms: 4000 })
    out({ type: 'system', subtype: 'ui_log', plugin: 'probe', text: 'build finished' })
    out({
      type: 'system',
      subtype: 'commands_changed',
      commands: [
        { name: 'compact', description: 'Clear the history', argumentHint: '', aliases: [], builtin: true },
        { name: 'review', description: 'Review', argumentHint: '' },
        { name: 'pdf', description: 'PDF files (claude.ai sync)', argumentHint: '', aliases: [] },
        { name: 'server:prompt (MCP)', description: 'A prompt', argumentHint: '' },
        { name: 'replay', description: 'Replay the last turn', argumentHint: '<turn>' },
      ],
    })
    waiting = (answer) => finish(`mod answered: ${JSON.stringify(answer.updatedInput?.answers ?? null)}`)
    out({
      type: 'control_request',
      request_id: 'mod-ask-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'toolu_plugin_1',
        input: { questions: [{ question: 'Pick one', header: 'Plugin', options: [{ label: 'Red', description: '' }], multiSelect: false }] },
      },
    })
    return
  }
  if (text.includes('limit me')) {
    // A limit refusing the turn, as the CLI says it: the window first, then the conversation's own answer.
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } })
    out({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your limit" }] } })
    out({ type: 'result', subtype: 'success', is_error: true, session_id: session })
    return
  }
  if (text.includes('agents')) {
    // A turn that leaves an agent working in the background.
    out({ type: 'system', subtype: 'task_started', task_id: 'agent-1', task_type: 'local_agent', description: 'review' })
    finish('started an agent')
    return
  }
  if (text.includes('unknown control')) {
    waiting = undefined
    out({ type: 'control_request', request_id: 'odd-1', request: { subtype: 'something_new' } })
    return
  }
  if (text.includes('slow turn')) {
    stubborn = text.includes('stubborn')
    slowTurn = setTimeout(() => {
      slowTurn = undefined
      finish(`slow: ${text}`)
    }, text.includes('very slow') ? 3000 : 300)
    return
  }
  // Split one event over two writes, as a pipe may. A message said during an echo is answered after it.
  const event = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${text}` }] } })
  echoes = echoes.then(
    () =>
      new Promise((resolve) => {
        held = []
        process.stdout.write(event.slice(0, 10))
        setTimeout(() => {
          process.stdout.write(event.slice(10) + '\n')
          const waiting = held
          held = undefined
          for (const line of waiting) process.stdout.write(line)
          out({ type: 'result', subtype: 'success', session_id: session })
          if (args.includes('--prompt-suggestions')) out({ type: 'prompt_suggestion', suggestion: `after ${text}`, session_id: session })
          resolve()
        }, 20)
      }),
  )
})
