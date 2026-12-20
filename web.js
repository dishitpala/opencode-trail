// opencode-trail: web access (server side).
//
// Lists the URLs the agent and its subagents access during a turn, so the user
// can check where web data came from. Each one shows as a sub-row of the step
// that is running: "Reading opencode.ai/docs/build", with the full URL a click
// away.
//
// Sources (server events):
//   session.tool.input.started  { sessionID, id, name }
//   session.tool.called         { sessionID, id, input }
//   session.tool.success        { sessionID, id }
//   session.tool.failed         { sessionID, id }
//
// Tools covered: webfetch/fetch (url), websearch (query), download (url), and
// any URL in a shell command (curl, wget, git clone…) or a Code Mode script
// (fetch, browser tabs…).
//
// RPC method: web { sessionID } -> { web: WebAccess[] }        (this turn's list)
// Event:      rpc.opencode-trail.web { sessionID, web }
//
// WebAccess = { id, sessionID, url, label, kind: "page"|"search", via, tool,
//               status: "running"|"done"|"error", started, ended }

import { rootSession, stepForSession } from "./subagents.js"
import { commandParts } from "./commands.js"
import { downloadPart } from "./downloads.js"
import { stepOf } from "./steps.js"

// Programs whose URL arguments are real requests. A URL that is only
// mentioned (in an echo, a script's source, a grep pattern) isn't listed.
const NETWORK_PROGRAMS = /^(curl|wget|aria2c|http|https|xh|httpie|git|yt-dlp|lynx|w3m|links|open|xdg-open|hf|huggingface-cli|pip|pip3|uv|npm|pnpm|yarn|bun|npx|brew|go)$/
// In a script, only URLs that are fetched or opened count.
const SCRIPT_URL_RE = /(?:fetch|get|post|request|open|goto|navigate|download|axios(?:\.\w+)?)\s*\(\s*(?:\{\s*url\s*:\s*)?["'`](https?:\/\/[^"'`\s]+)["'`]|\burl\s*:\s*["'`](https?:\/\/[^"'`\s]+)["'`]/g

const EMIT_INTERVAL_MS = 150
const MAX_PER_SESSION = 60 // per turn
const MAX_URLS_PER_CALL = 6 // a script that touches many URLs lists the first few
const URL_RE = /https?:\/\/[^\s"'`<>()\[\]{}\\|^]+/g

const state = (globalThis.__opencodeTrailWeb ??= {
  sessions: new Map(), // root session id -> Map<id, WebAccess>
  toolNames: new Map(), // tool call id -> tool name
  calls: new Map(), // tool call id -> [WebAccess ids]
  seen: new Set(), // tool call ids already handled (more than one plugin instance)
  emitters: new Set(),
  lastEmit: new Map(),
})

function emit(entry, force = false) {
  const now = Date.now()
  if (!force && now - (state.lastEmit.get(entry.id) ?? 0) < EMIT_INTERVAL_MS) return
  state.lastEmit.set(entry.id, now)
  const send = state.emitters.values().next().value
  if (!send) return
  Promise.resolve(send({ sessionID: entry.sessionID, web: { ...entry } })).catch(() => {})
}

export function listWeb(sessionID) {
  const session = state.sessions.get(sessionID)
  return session ? [...session.values()].map((entry) => ({ ...entry })) : []
}

// A new message starts a new turn: forget the last turn's URLs.
export function clearWeb(sessionID) {
  const session = state.sessions.get(sessionID)
  if (!session) return
  for (const id of session.keys()) state.lastEmit.delete(id)
  state.sessions.delete(sessionID)
}

function cleanUrl(raw) {
  // Trailing punctuation from prose or code: "…/docs)." or "…/x',"
  return String(raw).replace(/[.,;:!?'"`)\]}>]+$/, "")
}

// "opencode.ai/docs/build", without the scheme, "www." or a trailing slash.
export function shortUrl(url) {
  try {
    const u = new URL(url)
    const host = u.host.replace(/^www\./, "")
    const path = (u.pathname + (u.search ? u.search : "")).replace(/\/$/, "")
    const text = host + (path === "/" ? "" : path)
    return text.length > 64 ? text.slice(0, 63) + "…" : text
  } catch {
    return String(url).slice(0, 64)
  }
}

function urlsIn(text) {
  const out = []
  for (const match of String(text ?? "").matchAll(URL_RE)) {
    const url = cleanUrl(match[0])
    try {
      const u = new URL(url)
      // Skip local servers and placeholders.
      if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(u.host) || /example\.(com|org)$/.test(u.host)) continue
    } catch {
      continue
    }
    if (!out.includes(url)) out.push(url)
    if (out.length >= MAX_URLS_PER_CALL) break
  }
  return out
}

// What a tool call reads from the web: [{ url, kind, label }]
export function webAccesses(name, input) {
  const tool = String(name ?? "").toLowerCase()
  const args = input && typeof input === "object" ? input : {}
  switch (tool) {
    case "webfetch":
    case "fetch":
    case "web_fetch":
      return args.url ? [{ url: String(args.url), kind: "page", label: `Reading ${shortUrl(args.url)}` }] : []
    case "websearch":
    case "web_search": {
      const query = String(args.query ?? args.q ?? "").trim()
      if (!query) return []
      const url = `https://duckduckgo.com/?q=${encodeURIComponent(query)}`
      return [{ url, kind: "search", label: `Searching the web for “${query.length > 50 ? query.slice(0, 49) + "…" : query}”`, query }]
    }
    case "download":
      // It has its own download row with a progress bar: no second row.
      return []
    case "shell":
    case "bash": {
      // The part that downloads already has a download row; list the others.
      const downloading = downloadPart(args.command ?? "")
      const requested = commandParts(args.command ?? "")
        .filter((part) => NETWORK_PROGRAMS.test(part.program) && part.text !== downloading)
        .flatMap((part) => urlsIn(part.text))
      return [...new Set(requested)].slice(0, MAX_URLS_PER_CALL).map((url) => ({ url, kind: "page", label: `Accessing ${shortUrl(url)}` }))
    }
    case "execute": {
      const requested = [...String(args.code ?? "").matchAll(SCRIPT_URL_RE)].map((m) => m[1] ?? m[2]).flatMap((url) => urlsIn(url))
      return [...new Set(requested)].slice(0, MAX_URLS_PER_CALL).map((url) => ({ url, kind: "page", label: `Accessing ${shortUrl(url)}` }))
    }
    default: {
      // MCP and other tools that take a URL.
      const url = typeof args.url === "string" ? args.url : typeof args.uri === "string" ? args.uri : ""
      return /^https?:\/\//.test(url) ? [{ url, kind: "page", label: `Accessing ${shortUrl(url)}` }] : []
    }
  }
}

function subagentLabel(sessionID) {
  const sub = globalThis.__opencodeTrailSubagents?.byChild?.get(sessionID)
  return sub ? sub.label : ""
}

function onToolStarted(data) {
  if (typeof data?.id !== "string" || typeof data.name !== "string") return
  state.toolNames.set(data.id, data.name)
  if (state.toolNames.size > 3000) state.toolNames.delete(state.toolNames.keys().next().value)
}

function onToolCalled(data) {
  if (typeof data?.sessionID !== "string" || typeof data.id !== "string") return
  if (state.seen.has(data.id)) return
  const name = state.toolNames.get(data.id)
  const found = webAccesses(name, data.input)
  if (!found.length) return
  state.seen.add(data.id)
  if (state.seen.size > 5000) state.seen.delete(state.seen.values().next().value)

  const root = rootSession(data.sessionID)
  let session = state.sessions.get(root)
  if (!session) state.sessions.set(root, (session = new Map()))
  const ids = []
  found.forEach((access, index) => {
    if (session.size >= MAX_PER_SESSION) session.delete(session.keys().next().value)
    const entry = {
      id: `web_${data.id}_${index}`,
      sessionID: root,
      step: stepForSession(data.sessionID),
      url: access.url,
      label: access.label,
      kind: access.kind,
      query: access.query ?? "",
      tool: String(name ?? ""),
      via: root === data.sessionID ? "" : subagentLabel(data.sessionID),
      status: "running",
      started: Date.now(),
      ended: null,
    }
    session.set(entry.id, entry)
    ids.push(entry.id)
    emit(entry, true)
  })
  state.calls.set(data.id, { root, ids })
  if (state.calls.size > 2000) state.calls.delete(state.calls.keys().next().value)
}

function onToolFinished(data, ok) {
  const call = state.calls.get(data?.id)
  if (!call) return
  state.calls.delete(data.id)
  const session = state.sessions.get(call.root)
  for (const id of call.ids) {
    const entry = session?.get(id)
    if (!entry || entry.status !== "running") continue
    entry.status = ok ? "done" : "error"
    entry.ended = Date.now()
    emit(entry, true)
  }
}

// Subscribes this plugin instance to tool events. Returns a cleanup function.
export function startWebWatcher(ctx, emitFn) {
  state.emitters.add(emitFn)
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.tool.input.started", "session.tool.called", "session.tool.success", "session.tool.failed"],
        signal: controller.signal,
      })) {
        if (event.type === "session.tool.input.started") onToolStarted(event.data)
        else if (event.type === "session.tool.called") onToolCalled(event.data)
        else if (event.type === "session.tool.success") onToolFinished(event.data, true)
        else if (event.type === "session.tool.failed") onToolFinished(event.data, false)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[opencode-trail] web watcher stopped", error)
    }
  })()
  return () => {
    controller.abort()
    state.emitters.delete(emitFn)
  }
}
