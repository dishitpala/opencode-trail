// opencode-trail: subagent progress (server side).
//
// Follows the subagents a session starts and reports, for each one, its task,
// agent type, what it is doing right now and when it finished. The Desktop GUI
// shows them as sub-rows of the step that is running.
//
// Sources (server events):
//   experimental.job.updated  { info: { kind: "subagent", childSessionID, sessionID, status, description, agent, time } }
//   session.tool.input.started  { sessionID, id, name }      tool name, in the subagent's own session
//   session.tool.called         { sessionID, id, input }     its input, for a short description
//
// activity is plain English ("Running the tests"); command is the shell
// command behind it, when it is running one (shown on demand in the GUI).
//
// RPC method: subagents { sessionID } -> { subagents: Subagent[] }
// Event:      rpc.opencode-trail.subagent { sessionID, subagent }
//
// Subagent = { id, sessionID, label, agent, activity, tools,
//              status: "running"|"done"|"error", started, ended, updated }

import { basename } from "node:path"
import { describeCommand } from "./commands.js"
import { descriptionFor } from "./explain.js"
import { stepOf } from "./steps.js"

const MAX_COMMAND = 4000

const EMIT_INTERVAL_MS = 250 // at most 4 updates a second per subagent
const KEEP_FINISHED_MS = 4000 // finished subagents stay listed briefly, then go
const MAX_TRACKED = 200

const state = (globalThis.__opencodeTrailSubagents ??= {
  byChild: new Map(), // child session id -> Subagent
  toolNames: new Map(), // tool call id -> tool name
  counted: new Set(), // tool call ids already counted (the plugin can run more than once)
  emitters: new Set(),
  lastEmit: new Map(),
})
state.counted ??= new Set() // the shared state can predate this field after a hot reload

state.trailing ??= new Map() // subagent id -> timer for an update held back by the rate limit

function emit(subagent, force = false) {
  const now = Date.now()
  const wait = EMIT_INTERVAL_MS - (now - (state.lastEmit.get(subagent.id) ?? 0))
  if (!force && wait > 0) {
    // Too soon: send the latest state once the interval has passed, so the
    // last activity is never lost.
    if (!state.trailing.has(subagent.id)) {
      state.trailing.set(subagent.id, setTimeout(() => {
        state.trailing.delete(subagent.id)
        emit(state.byChild.get(subagent.id) ?? subagent, true)
      }, wait))
    }
    return
  }
  clearTimeout(state.trailing.get(subagent.id))
  state.trailing.delete(subagent.id)
  state.lastEmit.set(subagent.id, now)
  const send = state.emitters.values().next().value
  if (!send) return
  Promise.resolve(send({ sessionID: subagent.sessionID, subagent: { ...subagent } })).catch(() => {})
}

export function listSubagents(sessionID) {
  const out = []
  for (const subagent of state.byChild.values()) if (subagent.sessionID === sessionID) out.push({ ...subagent })
  return out.sort((a, b) => a.started - b.started)
}

// The top session the user sees for a (sub)agent session.
export function rootSession(sessionID) {
  return rootOf(sessionID)
}

// The step work in a session belongs to: for the main session, the step
// running now; for a subagent (at any depth), the step that was running when
// its top-level subagent started.
export function stepForSession(sessionID) {
  let id = sessionID
  let top = null
  for (let i = 0; i < 10; i++) {
    const sub = state.byChild.get(id)
    if (!sub) break
    top = sub
    id = sub.sessionID
  }
  return top ? top.step ?? "" : stepOf(id)
}

// A subagent of a subagent is listed under the top session the user sees.
function rootOf(sessionID) {
  let id = sessionID
  for (let i = 0; i < 10; i++) {
    const parent = state.byChild.get(id)
    if (!parent) return id
    id = parent.sessionID
  }
  return id
}

function oneLine(text, max = 60) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim()
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line
}

function shortPath(path) {
  const value = String(path ?? "")
  return value ? basename(value) || value : ""
}

// "Reading server.js", "Searching for RPC_ID", "Running npm test", …
export function describeTool(name, input) {
  const tool = String(name ?? "").toLowerCase()
  const args = input && typeof input === "object" ? input : {}
  const path = args.path ?? args.filePath ?? args.file_path ?? args.file
  switch (tool) {
    case "read":
      return `Reading ${shortPath(path) || "a file"}`
    case "write":
      return `Writing ${shortPath(path) || "a file"}`
    case "edit":
    case "multiedit":
    case "patch":
    case "apply_patch":
      return `Editing ${shortPath(path) || "files"}`
    case "grep":
      return args.pattern ? `Searching for ${oneLine(args.pattern, 40)}` : "Searching"
    case "glob":
      return args.pattern ? `Finding ${oneLine(args.pattern, 40)}` : "Finding files"
    case "list":
    case "ls":
      return `Listing ${shortPath(path) || "files"}`
    case "shell":
    case "bash":
      if (!args.command) return "Running a command"
      return oneLine(descriptionFor(args.command, args) || describeCommand(args.command), 48)
    case "webfetch":
    case "fetch":
      return args.url ? `Fetching ${oneLine(String(args.url).replace(/^https?:\/\//, ""), 48)}` : "Fetching a page"
    case "websearch":
      return args.query ? `Searching the web for ${oneLine(args.query, 40)}` : "Searching the web"
    case "download":
      return `Downloading ${shortPath(args.path) || "a file"}`
    case "subagent":
    case "task":
      return `Starting ${oneLine(args.description ?? "a subagent", 40)}`
    case "plan_update":
    case "todowrite":
      return "Updating its plan"
    case "execute":
      return "Running a script"
    default:
      return tool ? `Using ${tool}` : ""
  }
}

function onJob(info) {
  if (!info || info.kind !== "subagent") return
  const child = info.childSessionID ?? info.id
  if (typeof child !== "string" || typeof info.sessionID !== "string") return
  let subagent = state.byChild.get(child)
  if (!subagent) {
    if (state.byChild.size >= MAX_TRACKED) {
      const oldest = state.byChild.keys().next().value
      state.byChild.delete(oldest)
    }
    const root = rootOf(info.sessionID)
    subagent = {
      id: child,
      sessionID: root,
      step: stepOf(root),
      label: oneLine(info.description || info.title || "Subagent", 70),
      agent: String(info.agent ?? ""),
      activity: "Starting…",
      command: "",
      tools: 0,
      status: "running",
      started: info.time?.started ?? Date.now(),
      ended: null,
      updated: Date.now(),
    }
    state.byChild.set(child, subagent)
  }
  const status = info.status === "running" || info.status === "pending" ? "running" : info.status === "completed" ? "done" : "error"
  const changed = status !== subagent.status
  subagent.status = status
  subagent.updated = Date.now()
  if (status !== "running") {
    subagent.ended = info.time?.completed ?? Date.now()
    subagent.activity = status === "done" ? "Done" : oneLine(info.error ?? info.status ?? "Stopped", 50)
    subagent.command = ""
    emit(subagent, true)
    setTimeout(() => {
      const current = state.byChild.get(child)
      if (current && current.status !== "running") {
        // Keep the entry for parent lookups of nested subagents, but hide it.
        current.hidden = true
        state.lastEmit.delete(child)
      }
    }, KEEP_FINISHED_MS)
    return
  }
  emit(subagent, changed)
}

function onToolStarted(data) {
  if (!state.byChild.has(data?.sessionID) || typeof data.id !== "string") return
  // Only remember the name: the detailed activity comes with the call's input.
  state.toolNames.set(data.id, data.name)
  if (state.toolNames.size > 2000) state.toolNames.delete(state.toolNames.keys().next().value)
}

function onToolCalled(data) {
  const subagent = state.byChild.get(data?.sessionID)
  if (!subagent || subagent.status !== "running") return
  const name = state.toolNames.get(data.id)
  if (state.counted.has(data.id)) return // same call reported to another plugin instance
  state.counted.add(data.id)
  if (state.counted.size > 5000) state.counted.delete(state.counted.values().next().value)
  subagent.tools += 1
  subagent.activity = describeTool(name, data.input) || subagent.activity
  const tool = String(name ?? "").toLowerCase()
  const command = (tool === "shell" || tool === "bash") && typeof data.input?.command === "string" ? data.input.command : ""
  subagent.command = command.trim().slice(0, MAX_COMMAND)
  subagent.updated = Date.now()
  emit(subagent)
}

export function visibleSubagents(sessionID) {
  return listSubagents(sessionID).filter((subagent) => !subagent.hidden)
}

// Subscribes this plugin instance to subagent events. Returns a cleanup function.
export function startSubagentWatcher(ctx, emitFn) {
  state.emitters.add(emitFn)
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["experimental.job.updated", "session.tool.input.started", "session.tool.called"],
        signal: controller.signal,
      })) {
        if (event.type === "experimental.job.updated") onJob(event.data?.info)
        else if (event.type === "session.tool.input.started") onToolStarted(event.data)
        else if (event.type === "session.tool.called") onToolCalled(event.data)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[opencode-trail] subagent watcher stopped", error)
    }
  })()
  return () => {
    controller.abort()
    state.emitters.delete(emitFn)
  }
}
