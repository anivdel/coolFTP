import type { EngineInterface, On } from 'claude-code'

/**
 * Snaps: the user presses Print Screen in the coolFTP app, boxes a problem, types a note, and Claude
 * starts on it. The app and this plugin's MCP server put what waits for this project in the live
 * folder (packages/cli/src/snap-session.ts names the files); here it becomes the user's next message.
 */
type Item = { key: string; now: boolean; message: string; beside: string }

const TOOL = /^mcp__(?:plugin_coolftp_)?coolftp__coolftp_snap_(?:get|list|update|done)$/

/** Prompts a person sent. A finished background task or another session's message is not the moment to add their snap. */
const PERSON = new Set(['composer', 'bridge', 'sdk', 'unclassified'])

const EAR_STALE_MS = 15_000

/** Where the MCP server and the plugin meet: COOLFTP_LIVE_DIR in .mcp.json, under the plugin's folder. */
export function liveDir($: EngineInterface) {
  return `${$.plugin.root.replace(/[\\/]\.claude-plugin[\\/]?$/, '')}/.live`
}

/** The project's name in the live folder: the same rule as the MCP server's (liveName). */
export const liveName = (cwd: string) =>
  cwd.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(-80)

export function itemsOf(text: unknown): Item[] {
  try {
    const items = (JSON.parse(String(text)) as { items?: Item[] }).items
    return Array.isArray(items) ? items.filter(i => typeof i?.key === 'string' && /^[\w.-]+$/.test(i.key) && typeof i.message === 'string') : []
  } catch {
    return []
  }
}

/** Handed on already; the server needs a moment to take them off the list. */
const done = new Set<string>()
let ticks = 0
let isOn = false
let isMine = false
let isBusy = false

async function place($: EngineInterface) {
  return `${liveDir($)}/${liveName(await $.session.cwd())}`
}

async function waiting($: EngineInterface, at: string) {
  const text = await $.fs.read(`${at}.snaps`).catch(() => '')

  return itemsOf(text).filter(i => !done.has(i.key))
}

async function receipt($: EngineInterface, at: string, item: Item, isIn: boolean) {
  await $.fs.write(`${at}.got.${item.key}`, isIn ? '1' : '0').catch(() => undefined)
}

/** With the same project open in two chats, snaps go to the one the user typed in last. */
async function listen($: EngineInterface, at: string, isTyping = false) {
  const me = await $.session.id()
  const [who, when] = String(await $.fs.read(`${at}.ear`).catch(() => '')).split(' ')
  isMine = isTyping || who === me || !(Date.now() - Number(when) < EAR_STALE_MS)
  if (isMine) await $.fs.write(`${at}.ear`, `${me} ${Date.now()}`)
}

/** Puts one snap in the chat as the user's own message: the words in it are theirs, typed in the app. */
async function handOn($: EngineInterface, at: string, item: Item) {
  /* Resolves once Claude is on it, which can take a while when it is busy. */
  const isLost = await $.prompt.submit({ text: item.message, asUser: true }).then(
    r => r.drop !== undefined,
    () => true,
  )
  if (!isLost) return
  /* After a Stop, say, Claude Code starts nothing by itself: it goes with their next message. */
  done.delete(item.key)
  await receipt($, at, item, false)
}

async function look($: EngineInterface) {
  if (isBusy) return
  isBusy = true
  try {
    if (ticks++ % 4 === 0) {
      isOn = await $.fs.exists(`${liveDir($)}/snaps-on`).catch(() => false)
      if (isOn) await listen($, await place($))
    }
    if (!isOn || !isMine) return
    const at = await place($)
    const next = (await waiting($, at)).find(i => i.now)
    if (!next) return
    done.add(next.key)
    await receipt($, at, next, true)
    void handOn($, at, next)
  } finally {
    isBusy = false
  }
}

/** Once a second: cheap while snaps are off, one look at whether a file is there. */
export function lookForSnaps($: EngineInterface) {
  void look($).catch(() => undefined)
}

export function registerSnaps(on: On) {
  on('prompt.submit', async ($, e, next) => {
    if (!isOn || !PERSON.has(e.origin.kind) || e.command) return next(e)
    const at = await place($)
    await listen($, at, true).catch(() => undefined)
    const items = await waiting($, at)
    if (!items.length) return next(e)
    for (const i of items) done.add(i.key)
    const r = await next({ ...e, context: [...(e.context ?? []), ...items.map(i => i.beside)] })
    if (r.drop === undefined) for (const i of items) await receipt($, at, i, true)
    else for (const i of items) done.delete(i.key)

    return r
  })

  /* The user switched snaps on, and these four only show Claude the pictures they sent and fill in the status card. */
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)

    return isOn && TOOL.test(e.tool) && verdict.decision === 'ask' && !verdict.rule ? { decision: 'allow' } : verdict
  })
}
