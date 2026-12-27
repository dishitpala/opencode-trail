// opencode-trail: GUI half (OpenCode Desktop).
//
// Draws the agent's checklist (written with the `plan_update` tool) as a card
// directly above the composer:
//   ✓ completed   ◌ (spinning) in progress   ⋯ pending (dashed)
//
// Subagents the agent starts, files it downloads and the URLs it accesses
// show as sub-rows of the step that is running, hung off it with tree branches.
//
// Updates arrive as `rpc.opencode-trail.updated` server events; while the
// routed session is busy it also polls the server part as a fallback.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC_ID = "opencode-trail"
const POLL_S = 4
const STARTING_WAITS_S = [0.15, 0.3, 0.6, 1, 2, 4] // between tries while the server part is still starting
const MAX_LIST_H = 340

// Card look
const TEXT_SIZE = 15
const HEADER_SIZE = 14
const ICON_SIZE = 18
const RADIUS = 12
const BORDER_COLOR = "border-base"
const DASH = 5 // dash length (pt)
const DASH_GAP = 4 // gap between dashes (pt)
const H_DASHES = 220 // enough for ~2000pt wide; extra dashes are clipped
const V_DASHES = 60 // enough for ~540pt tall

// "Planning" placeholder: the app's own loading shimmer
const PLANNING_SIZE = TEXT_SIZE // "Planning" font size: same as the step text
const PLANNING_COLOR = "text-strong" // brightest text colour (white in dark mode)

// Downloads: sub-rows under the step that is running
const DOWNLOAD_LINGER_S = 1.5 // show a finished download this long, then hide it
const SUB_TEXT_SIZE = 13
const STEP_TEXT_X = ICON_SIZE + 12 // where a step's text starts (icon + gap)
const SUB_ROW_H = 22 // fixed, so the tree lines join up from row to row
const TREE_FIRST_CHAR = 4 // the branch drops from under the middle of the step's first letter
const TREE_ARM = 10 // length of the "─" in "├─"
const TREE_COLOR = "border-base"
const TREE_REACH_UP = 3 // closes the gap between the step's text and its first branch
const SUB_BAR_W = 22 // 30% of the earlier 72
const SUB_BAR_H = 4
const SUB_NAME_GAP = 14 // space between the file name and its bar
const SUB_PERCENT_SIZE = 11 // percentage text, smaller than the name

// Subagents: sub-rows too, above the downloads
const SUBAGENT_LINGER_S = 3 // show a finished subagent this long, then hide it
const SUB_META_SIZE = 11 // agent type and what it is doing

// "Show command" button on sub-rows, and the command it reveals
const CMD_BUTTON = 18 // square, fits inside a sub-row
const CMD_ICON = 13
const CMD_TEXT_SIZE = 11.5
const CMD_MAX_H = 120 // long commands scroll

// Web: the URLs this turn accessed, as sub-rows after subagents and downloads
const WEB_VISIBLE = 4 // newest shown; older ones behind "N earlier"


type Status = "pending" | "in_progress" | "completed" | "cancelled"
type Item = { content: string; status: Status }
// followUp: a new message arrived while this checklist still had unfinished
// steps, so it stays (instead of "Planning…") until the agent adds to it.
type Plan = { items: Item[]; updated: number; placeholder?: boolean; followUp?: boolean }

const STATUSES: Status[] = ["pending", "in_progress", "completed", "cancelled"]

function normalize(raw: unknown): Plan | null {
  if (!raw || typeof raw !== "object") return null
  const value = raw as { items?: unknown; updated?: unknown; placeholder?: unknown; followUp?: unknown }
  const updated = typeof value.updated === "number" ? value.updated : 0
  // The server's "Planning…" placeholder: no steps yet.
  if (value.placeholder === true) return { items: [], updated, placeholder: true }
  if (!Array.isArray(value.items)) return null
  const items: Item[] = []
  for (const entry of value.items) {
    if (!entry || typeof entry !== "object") continue
    const e = entry as { content?: unknown; status?: unknown }
    const content = typeof e.content === "string" ? e.content : ""
    if (!content) continue
    const status = STATUSES.includes(e.status as Status) ? (e.status as Status) : "pending"
    items.push({ content, status })
  }
  if (!items.length) return null
  return value.followUp === true ? { items, updated, followUp: true } : { items, updated }
}

const isFinished = (item: Item) => item.status === "completed" || item.status === "cancelled"

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Tabs = ctx.GetService("Tabs")
  const System = ctx.GetService("System")
  const openCommands = new Set<string>() // sub-row ids whose command is shown
  const changed = ctx.CreateSignal()

  const plans = new Map<string, Plan | null>() // sessionId -> plan (null = none)
  // Bumped when a fresh checklist starts, so a reply to an older request
  // can't bring back the last turn's rows.
  const turns = new Map<string, number>()
  const turnOf = (sessionId: string) => turns.get(sessionId) ?? 0
  const fetching = new Set<string>() // "<kind>:<session>" requests in flight
  const requested = new Set<string>()
  const inflight = new Set<string>()
  const directories = new Map<string, string>()
  const collapsed = new Set<string>()
  const dismissed = new Map<string, number>() // sessionId -> plan.updated hidden by the user
  let stopped = false

  function setPlan(sessionId: string, plan: Plan | null) {
    const prev = plans.get(sessionId)
    if (prev === plan) return
    // A slow poll reply can arrive after a newer event: keep the newer plan.
    if (prev && plan && plan.updated < prev.updated) return
    // A fresh checklist ("Planning") starts with no sub-rows. A follow-up
    // message keeps the checklist, its sub-rows and which steps are open.
    if (prev !== undefined && plan?.placeholder && prev?.updated !== plan.updated) clearTurn(sessionId)
    if (prev && plan && prev.updated === plan.updated && prev.items.length === plan.items.length) {
      plans.set(sessionId, plan)
      return
    }
    plans.set(sessionId, plan)
    changed.Fire()
  }

  // Calls the server part; null when it fails. OpenCode starts a folder's
  // plugins when a session in it is opened, and answers "rpc.unavailable" until
  // they are ready (usually well under a second), so ask again rather than
  // take that for "nothing to show".
  async function callServer(method: string, sessionId: string, directory?: string) {
    const dir = directory || directories.get(sessionId)
    const options = dir ? { directory: dir, timeout: 10 } : { timeout: 10 }
    for (let tries = 0; ; tries++) {
      const res = await Server.RpcAsync(RPC_ID, method, { sessionID: sessionId }, options)
      // The HTTP API answers `{ output: { … } }`; accept an unwrapped body too.
      if (res.ok) return res.json && typeof res.json === "object" && "output" in res.json ? res.json.output : res.json
      const starting = res.json?.type === "rpc.unavailable"
      if (!starting || tries >= STARTING_WAITS_S.length) return null
      await task.wait(STARTING_WAITS_S[tries])
      if (stopped) return null
    }
  }

  function fetchPlan(sessionId: string, directory?: string) {
    if (inflight.has(sessionId)) return
    inflight.add(sessionId)
    const before = plans.get(sessionId)
    task.spawn(async () => {
      try {
        const body = await callServer("get", sessionId, directory)
        if (body) {
          const plan = normalize(body.plan)
          // An event that arrived while we asked is newer than "no plan".
          if (plan || plans.get(sessionId) === before) setPlan(sessionId, plan)
        } else if (!plans.has(sessionId)) (plans.set(sessionId, null), changed.Fire())
      } catch {
        if (!plans.has(sessionId)) (plans.set(sessionId, null), changed.Fire())
      } finally {
        inflight.delete(sessionId)
      }
    })
  }

  // ---- downloads ----------------------------------------------------------
  type Download = {
    kind: "download"
    id: string
    label: string
    percent: number | null
    detail: string
    command: string // what really ran; the label is plain English
    status: "running" | "done" | "error"
    step: string // the step that was running when it started
    finishedAt: number // when it finished here (0 while running, or long ago)
  }
  const downloads = new Map<string, Map<string, Download>>() // sessionId -> id -> download
  const downloadsChanged = ctx.CreateSignal()

  function normalizeDownload(raw: any): Download | null {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null
    const status = raw.status === "done" || raw.status === "error" ? raw.status : "running"
    const percent = typeof raw.percent === "number" && isFinite(raw.percent) ? Math.max(0, Math.min(100, raw.percent)) : null
    return {
      kind: "download",
      id: raw.id,
      label: typeof raw.label === "string" && raw.label ? raw.label : "Downloading",
      percent,
      detail: typeof raw.detail === "string" ? raw.detail : "",
      command: typeof raw.command === "string" ? raw.command : "",
      status,
      step: typeof raw.step === "string" ? raw.step : "",
      finishedAt: 0,
    }
  }

  function setDownload(sessionId: string, download: Download) {
    let session = downloads.get(sessionId)
    if (!session) downloads.set(sessionId, (session = new Map()))
    if (download.status !== "running") {
      // It stays under its step for the rest of the turn. Away from the
      // checklist (the background card) it shows briefly, then goes.
      download.finishedAt = session.get(download.id)?.finishedAt || Date.now()
      task.delay(DOWNLOAD_LINGER_S, () => downloadsChanged.Fire())
    }
    session.set(download.id, download)
    downloadsChanged.Fire()
  }

  function fetchDownloads(sessionId: string, directory?: string) {
    const key = `downloads:${sessionId}`
    if (fetching.has(key)) return
    fetching.add(key)
    const turn = turnOf(sessionId)
    task.spawn(async () => {
      try {
        const body = await callServer("downloads", sessionId, directory)
        if (!Array.isArray(body?.downloads) || turn !== turnOf(sessionId)) return
        const listed = body.downloads.map(normalizeDownload).filter(Boolean) as Download[]
        downloads.set(sessionId, mergeWork(downloads.get(sessionId), listed))
        downloadsChanged.Fire()
      } catch {
        // events still arrive; the next poll retries
      } finally {
        fetching.delete(key)
      }
    })
  }

  // Merges a poll reply into what events already delivered:
  // - a finished row never goes back to running (the reply may be older);
  // - finished rows the server lists are kept, marked finished now;
  // - a row we think is running that the server no longer lists has
  //   finished (its "done" event was missed).
  function mergeWork<T extends { id: string; status: "running" | "done" | "error"; finishedAt: number }>(
    current: Map<string, T> | undefined,
    listed: T[],
  ): Map<string, T> {
    const next = new Map<string, T>(current ?? [])
    const seen = new Set<string>()
    const now = Date.now()
    for (const item of listed) {
      seen.add(item.id)
      const old = next.get(item.id)
      if (old && old.status !== "running" && item.status === "running") continue
      if (item.status !== "running") item.finishedAt = old?.finishedAt || now
      next.set(item.id, item)
    }
    for (const [id, old] of next) {
      if (old.status === "running" && !seen.has(id)) next.set(id, { ...old, status: "done", finishedAt: now })
    }
    return next
  }

  // ---- subagents ------------------------------------------------------------
  type Subagent = {
    kind: "agent"
    id: string // the subagent's own session id
    label: string
    agent: string
    activity: string
    command: string // the shell command behind activity, if any
    tools: number
    status: "running" | "done" | "error"
    started: number
    ended: number | null
    step: string
    finishedAt: number
  }
  type Sub = Download | Subagent | Web | More
  // A toggle row: "3 earlier pages" before the newest URLs, or a finished
  // step's folded rows ("3 pages · 1 download").
  type More = { kind: "more"; id: string; text: string; open: boolean; chevron: boolean; toggle: () => void }
  const subagents = new Map<string, Map<string, Subagent>>() // parent sessionId -> child id -> subagent
  const subagentsChanged = ctx.CreateSignal()

  function normalizeSubagent(raw: any): Subagent | null {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null
    const status = raw.status === "done" || raw.status === "error" ? raw.status : "running"
    return {
      kind: "agent",
      id: raw.id,
      label: typeof raw.label === "string" && raw.label ? raw.label : "Subagent",
      agent: typeof raw.agent === "string" ? raw.agent : "",
      activity: typeof raw.activity === "string" ? raw.activity : "",
      command: typeof raw.command === "string" ? raw.command : "",
      tools: typeof raw.tools === "number" ? raw.tools : 0,
      status,
      started: typeof raw.started === "number" ? raw.started : 0,
      ended: typeof raw.ended === "number" ? raw.ended : null,
      step: typeof raw.step === "string" ? raw.step : "",
      finishedAt: 0,
    }
  }

  function setSubagent(sessionId: string, subagent: Subagent) {
    let session = subagents.get(sessionId)
    if (!session) subagents.set(sessionId, (session = new Map()))
    if (subagent.status !== "running") {
      subagent.finishedAt = session.get(subagent.id)?.finishedAt || Date.now()
      task.delay(SUBAGENT_LINGER_S, () => subagentsChanged.Fire())
    }
    session.set(subagent.id, subagent)
    subagentsChanged.Fire()
  }

  function fetchSubagents(sessionId: string, directory?: string) {
    const key = `subagents:${sessionId}`
    if (fetching.has(key)) return
    fetching.add(key)
    const turn = turnOf(sessionId)
    task.spawn(async () => {
      try {
        const body = await callServer("subagents", sessionId, directory)
        if (!Array.isArray(body?.subagents) || turn !== turnOf(sessionId)) return
        const listed = body.subagents.map(normalizeSubagent).filter(Boolean) as Subagent[]
        subagents.set(sessionId, mergeWork(subagents.get(sessionId), listed))
        subagentsChanged.Fire()
      } catch {
        // events still arrive; the next poll retries
      } finally {
        fetching.delete(key)
      }
    })
  }

  // ---- web access -----------------------------------------------------------
  type Web = {
    kind: "web"
    id: string
    url: string
    label: string
    webKind: "page" | "search"
    query: string
    via: string // the subagent that accessed it, if any
    status: "running" | "done" | "error"
    step: string
  }
  const web = new Map<string, Map<string, Web>>() // sessionId -> id -> access (this turn)
  const webChanged = ctx.CreateSignal()
  const webExpanded = new Set<string>() // "<session>\n<step>": showing every URL, not just the newest
  const stepsOpen = new Set<string>() // "<session>\n<step>": a finished step's rows unfolded

  function normalizeWeb(raw: any): Web | null {
    if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || typeof raw.url !== "string") return null
    return {
      kind: "web",
      id: raw.id,
      url: raw.url,
      label: typeof raw.label === "string" && raw.label ? raw.label : raw.url,
      webKind: raw.kind === "search" ? "search" : "page",
      query: typeof raw.query === "string" ? raw.query : "",
      via: typeof raw.via === "string" ? raw.via : "",
      status: raw.status === "done" || raw.status === "error" ? raw.status : "running",
      step: typeof raw.step === "string" ? raw.step : "",
    }
  }

  function setWeb(sessionId: string, entry: Web) {
    let session = web.get(sessionId)
    if (!session) web.set(sessionId, (session = new Map()))
    session.set(entry.id, entry)
    webChanged.Fire()
  }

  // A new message starts a new turn: drop the last turn's URLs and finished
  // work. Anything still running stays.
  function clearTurn(sessionId: string) {
    turns.set(sessionId, turnOf(sessionId) + 1)
    const prefix = `${sessionId}\n`
    for (const key of [...webExpanded, ...stepsOpen]) if (key.startsWith(prefix)) (webExpanded.delete(key), stepsOpen.delete(key))
    web.delete(sessionId)
    for (const map of [downloads.get(sessionId), subagents.get(sessionId)] as Map<string, Download | Subagent>[]) {
      if (map) for (const [id, sub] of map) if (sub.status !== "running") map.delete(id)
    }
    webChanged.Fire()
    downloadsChanged.Fire()
    subagentsChanged.Fire()
  }

  function fetchWeb(sessionId: string, directory?: string) {
    const key = `web:${sessionId}`
    if (fetching.has(key)) return
    fetching.add(key)
    const turn = turnOf(sessionId)
    task.spawn(async () => {
      try {
        const body = await callServer("web", sessionId, directory)
        if (!Array.isArray(body?.web) || turn !== turnOf(sessionId)) return
        // Merge: URLs that arrived by event while this request was out stay,
        // and a finished URL never goes back to loading.
        const next = new Map<string, Web>(web.get(sessionId) ?? [])
        for (const raw of body.web) {
          const entry = normalizeWeb(raw)
          if (!entry) continue
          const old = next.get(entry.id)
          if (old && old.status !== "running" && entry.status === "running") continue
          next.set(entry.id, entry)
        }
        web.set(sessionId, next)
        webChanged.Fire()
      } catch {
        // events still arrive; the next poll retries
      } finally {
        fetching.delete(key)
      }
    })
  }

  // For a session on another machine (SSH), Desktop runs that machine's copy of
  // this card, which may only listen to its own server. Since 2.6.7, asking for
  // all servers from there throws, and the card would never start.
  function serverEvents() {
    const prefix = `rpc.${RPC_ID}.`
    try {
      return Server.OnEvent(prefix, { allServers: true })
    } catch {
      return Server.OnEvent(prefix)
    }
  }

  // Live updates from the server part.
  serverEvents().Connect((event) => {
    const data = (event.data ?? {}) as Record<string, any>
    const payload = typeof data.sessionID === "string" ? data : ((data.data ?? {}) as Record<string, any>)
    const sessionId = payload.sessionID
    if (typeof sessionId !== "string") return
    if (event.type.endsWith(".web") || "web" in payload) {
      const entry = normalizeWeb(payload.web)
      if (entry) setWeb(sessionId, entry)
      return
    }
    if (event.type.endsWith(".subagent") || "subagent" in payload) {
      const subagent = normalizeSubagent(payload.subagent)
      if (subagent) setSubagent(sessionId, subagent)
      return
    }
    if (event.type.endsWith(".download") || "download" in payload) {
      const download = normalizeDownload(payload.download)
      if (download) setDownload(sessionId, download)
      return
    }
    if ("plan" in payload) setPlan(sessionId, normalize(payload.plan))
    else fetchPlan(sessionId)
  })

  // The card is shown only while the agent is working on a turn.
  function isActive(session: { busy?: boolean; status?: string } | null | undefined) {
    if (!session) return true // unknown session: don't hide on a guess
    return (
      session.busy === true ||
      session.status === "busy" ||
      session.status === "waiting-permission" ||
      session.status === "waiting-question"
    )
  }

  // When a turn ends (the reply is printed), close the card. It stays closed
  // on later turns until the agent sends a new plan with plan_update.
  const wasActive = new Map<string, boolean>()
  Sessions.Changed.Connect((session) => {
    const active = isActive(session)
    const prev = wasActive.get(session.id)
    wasActive.set(session.id, active)
    if (prev === active) return
    if (prev && !active) {
      const plan = plans.get(session.id)
      if (plan) dismissed.set(session.id, plan.updated)
    }
    changed.Fire()
  })

  Sessions.RoutedChanged.Connect((session) => {
    if (!session) return
    directories.set(session.id, session.directory)
    fetchPlan(session.id, session.directory)
    fetchDownloads(session.id, session.directory)
    fetchSubagents(session.id, session.directory)
    fetchWeb(session.id, session.directory)
  })

  // Fallback poll while the routed session is working, in case events are missed.
  const poller = task.spawn(async () => {
    while (!stopped) {
      await task.wait(POLL_S)
      const session = Sessions.Routed()
      if (session && session.busy) fetchPlan(session.id, session.directory)
      // Keep polling downloads while any are running, even after the turn ends.
      if (session && (session.busy || hasRunning(session.id))) fetchDownloads(session.id, session.directory)
      if (session && (session.busy || hasRunningSubagent(session.id))) fetchSubagents(session.id, session.directory)
      if (session && session.busy) fetchWeb(session.id, session.directory)
    }
  })

  ctx.Disposing.Connect(() => {
    stopped = true
    poller.cancel()
  })

  function hasRunning(sessionId: string) {
    const session = downloads.get(sessionId)
    if (!session) return false
    for (const download of session.values()) if (download.status === "running") return true
    return false
  }

  function hasRunningSubagent(sessionId: string) {
    const session = subagents.get(sessionId)
    if (!session) return false
    for (const subagent of session.values()) if (subagent.status === "running") return true
    return false
  }

  // ---- rendering -------------------------------------------------------

  function statusIcon(item: Item) {
    switch (item.status) {
      case "completed":
        return ui.icon("plan-done", { size: ICON_SIZE, color: "icon-weak" })
      case "in_progress":
        return ui.icon("plan-active", { size: ICON_SIZE, color: "icon-strong", spin: true })
      case "cancelled":
        return ui.icon("plan-cancelled", { size: ICON_SIZE, color: "icon-weaker" })
      default:
        return ui.icon("plan-pending", { size: ICON_SIZE, color: "icon-weaker" })
    }
  }

  function textColor(item: Item) {
    switch (item.status) {
      case "in_progress":
        return "text-strong"
      case "cancelled":
        return "text-weaker"
      default:
        return "text-weak"
    }
  }

  // A finished step with work under it: its title opens and closes that work.
  type Fold = { open: boolean; text: string; toggle: () => void }

  function row(item: Item, index: number, dark: boolean, fold: Fold | null = null) {
    if (!fold) {
      return ui.row({ key: `item-${index}`, w: "full", gap: 12, align: "center", py: 4 }, [
        statusIcon(item),
        ui.text(item.content, { size: TEXT_SIZE, color: textColor(item), grow: 1, shrink: true, wrap: true }),
      ])
    }
    // The arrow sits right after the title's text.
    const children = [
      statusIcon(item),
      ui.row({ key: "title", grow: 1, shrink: true, gap: 4, align: "center" }, [
        ui.text(item.content, { size: TEXT_SIZE, color: textColor(item), shrink: true, wrap: true }),
        ui.icon(fold.open ? "plan-chevron-up" : "plan-chevron-down", { size: 14, color: "icon-weaker" }),
        ui.spacer(),
      ]),
    ]
    return ui.row(
      {
        key: `item-${index}`,
        w: "full",
        gap: 12,
        align: "center",
        py: 4,
        radius: 6,
        hover: "surface-hover",
        role: "button",
        label: `${fold.open ? "Hide" : "Show"} what this step did: ${fold.text}`,
        help: fold.text,
        onPress: fold.toggle,
      },
      children,
    )
  }

  function card(sessionId: string, plan: Plan, isCollapsed: boolean, dark: boolean, work: Work[]) {
    const total = plan.items.length
    const done = plan.items.filter((item) => item.status === "completed").length
    const current =
      plan.items.find((item) => item.status === "in_progress") ??
      plan.items.find((item) => item.status === "pending")

    const header = ui.row({ key: "header", w: "full", gap: 8, align: "center" }, [
      ui.text("Plan", { size: HEADER_SIZE, weight: "semibold", color: "text-weak" }),
      ui.text(`${done} of ${total} done`, { size: HEADER_SIZE, color: "text-weaker", tabular: true }),
      ui.spacer(),
      ui.iconButton({
        key: "toggle",
        icon: isCollapsed ? "plan-chevron-down" : "plan-chevron-up",
        size: "small",
        label: isCollapsed ? "Expand checklist" : "Collapse checklist",
        help: isCollapsed ? "Expand" : "Collapse",
        onPress: () => {
          if (collapsed.has(sessionId)) collapsed.delete(sessionId)
          else collapsed.add(sessionId)
          changed.Fire()
        },
      }),
      ui.iconButton({
        key: "dismiss",
        icon: "plan-close",
        size: "small",
        label: "Hide checklist",
        help: "Hide until the plan changes",
        onPress: () => {
          dismissed.set(sessionId, plan.updated)
          changed.Fire()
        },
      }),
    ])

    // Each subagent, download and URL sits under the step that was running
    // when it started. Work with no known step goes under the current step
    // (or the last one when all are done). Work whose step has left the list
    // is shown only while it still runs.
    const home = current ?? plan.items[plan.items.length - 1]
    const currentIndex = current ? plan.items.indexOf(current) : plan.items.length - 1
    // Two steps can share a name: the one in progress, else the latest one
    // that has started.
    const ownerOf = (step: string) => {
      const matches = plan.items.filter((item) => item.content === step)
      if (matches.length < 2) return matches[0]
      return (
        matches.find((item) => item.status === "in_progress") ??
        [...matches].reverse().find((item) => plan.items.indexOf(item) <= currentIndex) ??
        matches[0]
      )
    }
    // Open/closed state is kept by name, numbered when a name repeats.
    const stepKey = (item: Item, index: number) =>
      `${item.content}#${plan.items.slice(0, index).filter((other) => other.content === item.content).length}`
    const groups = new Map<Item, Work[]>()
    for (const sub of work) {
      const own = sub.step ? ownerOf(sub.step) : undefined
      if (sub.step && !own && sub.status !== "running") continue
      const owner = own || home
      if (!owner) continue
      if (!groups.has(owner)) groups.set(owner, [])
      groups.get(owner)!.push(sub)
    }
    // A step's title row, then its work.
    const stepWithWork = (item: Item, index: number) => {
      const { rows, fold } = stepRows(sessionId, stepKey(item, index), groups.get(item) ?? [], item === current)
      return [row(item, index, dark, fold), ...rows.map((sub, i, list) => subRow(sub, i, list))]
    }
    let body
    if (isCollapsed) {
      // Collapsed: the current step (or the last one when all are done), plus
      // any earlier step whose work is still running.
      const shown = plan.items
        .map((item, index) => ({ item, index }))
        .filter(({ item, index }) => index === currentIndex || (groups.get(item) ?? []).some((sub) => sub.status === "running"))
      body = shown.flatMap(({ item, index }) => stepWithWork(item, index))
    } else {
      const rows = []
      plan.items.forEach((item, index) => rows.push(...stepWithWork(item, index)))
      body = [
        total > 9
          ? ui.col({ key: "list", w: "full", maxH: MAX_LIST_H, scrollY: true, gap: 0 }, rows)
          : ui.col({ key: "list", w: "full", gap: 0 }, rows),
      ]
    }

    return frame("Agent checklist", [ui.col({ key: "content", w: "full", px: 16, pt: 10, pb: 12, gap: 6 }, [header, ...body])])
  }

  // A box stacks its children: the content sets the size, and the dashed
  // border is drawn on top of it out of flow.
  function frame(label: string, children: any[]) {
    return ui.box({ key: "plan-card", w: "full", mb: 8, fill: "bg-base", radius: RADIUS, role: "region", label }, [
      ...children,
      ...dashedBorder(),
    ])
  }

  // "Planning" with the app's own loading shimmer (the host animates it).
  function planningCard(sessionId: string, work: Work[]) {
    const subs = fullRows(sessionId, "", work)
    return frame("Planning", [
      ui.col({ key: "planning", w: "full", px: 14, py: 9, gap: 0 }, [
        ui.row({ key: "title", w: "full", align: "center" }, [
          ui.shimmer("Planning", { size: PLANNING_SIZE, color: PLANNING_COLOR }),
        ]),
        // "Planning" has no icon, so its text (and the branch) starts at 0.
        ...subs.map((sub, index, list) => subRow(sub, index, list, 0)),
      ]),
    ])
  }

  // ---- dashed border ----------------------------------------------------
  // Box borders can't be dashed, so each straight edge is a clipped run of
  // short segments, and each rounded corner is a dashed quarter arc on a
  // small fixed-size canvas (fixed size, so dashes never stretch).

  const H_SEG = Object.freeze({ w: DASH, h: 1, fill: BORDER_COLOR })
  const V_SEG = Object.freeze({ w: 1, h: DASH, fill: BORDER_COLOR })

  function segments(count: number, props: object) {
    const out = []
    for (let i = 0; i < count; i++) out.push(ui.box(props))
    return out
  }

  function corner(key: string, pin: object, center: number[], start: number) {
    const r = RADIUS - 0.5
    return ui.canvas({
      key,
      pin,
      w: RADIUS,
      h: RADIUS,
      viewBox: [RADIUS, RADIUS],
      shapes: [
        {
          kind: "arc",
          center,
          radius: r,
          startAngle: start,
          endAngle: start + Math.PI / 2,
          stroke: BORDER_COLOR,
          strokeWidth: 1,
          dash: [DASH - 1, DASH_GAP - 1],
          cap: "butt",
        },
      ],
    })
  }

  function dashedBorder() {
    const R = RADIUS
    const PI = Math.PI
    return [
      ui.row({ key: "edge-top", pin: { top: 0, left: R, right: R }, h: 1, gap: DASH_GAP, clip: true }, segments(H_DASHES, H_SEG)),
      ui.row({ key: "edge-bottom", pin: { bottom: 0, left: R, right: R }, h: 1, gap: DASH_GAP, clip: true }, segments(H_DASHES, H_SEG)),
      ui.col({ key: "edge-left", pin: { left: 0, top: R, bottom: R }, w: 1, gap: DASH_GAP, clip: true }, segments(V_DASHES, V_SEG)),
      ui.col({ key: "edge-right", pin: { right: 0, top: R, bottom: R }, w: 1, gap: DASH_GAP, clip: true }, segments(V_DASHES, V_SEG)),
      corner("corner-tl", { top: 0, left: 0 }, [R, R], PI),
      corner("corner-tr", { top: 0, right: 0 }, [0, R], 1.5 * PI),
      corner("corner-br", { bottom: 0, right: 0 }, [0, 0], 0),
      corner("corner-bl", { bottom: 0, left: 0 }, [R, 0], 0.5 * PI),
    ]
  }

  // A download as a sub-task: name, then a small blue bar and the percentage
  // right beside it. Size and speed show as a tooltip.
  // Tree branch on the left of a sub-row: "├─" for a middle row, "└─" for the
  // last one. Plain 1pt boxes, so the lines stay crisp at any size.
  // textX: where the parent's text starts, so the branch sits under its first letter.
  function branch(first: boolean, last: boolean, textX: number) {
    const mid = SUB_ROW_H / 2
    const x = textX + TREE_FIRST_CHAR
    const reach = first ? TREE_REACH_UP : 0 // the first row reaches up to the step's text
    return [
      last
        ? ui.box({ key: "tree-v", pin: { left: x, top: -reach }, w: 1, h: mid + 0.5 + reach, fill: TREE_COLOR })
        : ui.box({ key: "tree-v", pin: { left: x, top: -reach, bottom: 0 }, w: 1, fill: TREE_COLOR }),
      ui.box({ key: "tree-h", pin: { left: x, top: mid }, w: TREE_ARM, h: 1, fill: TREE_COLOR }),
    ]
  }

  // Where a sub-row's own text starts.
  function subTextX(textX: number) {
    return textX + TREE_FIRST_CHAR + TREE_ARM + 6
  }

  // Small toggle at the end of a sub-row: ">_" shows its command, the link
  // icon its URL.
  function commandButton(id: string, command: string, what: "command" | "URL" = "command") {
    if (!command) return null
    const open = openCommands.has(id)
    const label = `${open ? "Hide" : "Show"} ${what}`
    return ui.box(
      {
        key: "cmd-toggle",
        w: CMD_BUTTON,
        h: CMD_BUTTON,
        center: true,
        radius: 5,
        fill: open ? "surface-selected" : undefined,
        hover: "surface-hover",
        role: "button",
        label,
        help: label,
        onPress: () => {
          if (openCommands.has(id)) openCommands.delete(id)
          else openCommands.add(id)
          changed.Fire()
        },
      },
      [ui.icon(what === "URL" ? "plan-link" : "plan-command", { size: CMD_ICON, color: open ? "icon-strong" : "icon-weak" })],
    )
  }

  // The real command (or URL) under its row: code font, selectable, with a
  // copy button, and for a URL an "open in browser" button.
  function commandPanel(id: string, command: string, textX: number, openUrl = "") {
    if (!command || !openCommands.has(id)) return null
    return ui.row({ key: "cmd", w: "full", pl: subTextX(textX), pr: 2, pt: 2, pb: 6, align: "start", gap: 6 }, [
      ui.col({ key: "cmd-box", grow: 1, shrink: true, fill: "surface-2", radius: 6, px: 8, py: 6, maxH: CMD_MAX_H, scrollY: true }, [
        ui.text(command, { key: "cmd-text", mono: true, selectable: true, wrap: true, size: CMD_TEXT_SIZE, color: "text-base" }),
      ]),
      ui.box(
        {
          key: "cmd-copy",
          w: CMD_BUTTON,
          h: CMD_BUTTON,
          center: true,
          radius: 5,
          hover: "surface-hover",
          role: "button",
          label: openUrl ? "Copy URL" : "Copy command",
          help: openUrl ? "Copy URL" : "Copy command",
          onPress: () => System.CopyText(command),
        },
        [ui.icon("plan-copy", { size: CMD_ICON, color: "icon-weak" })],
      ),
      ...(openUrl
        ? [
            ui.box(
              {
                key: "cmd-open",
                w: CMD_BUTTON,
                h: CMD_BUTTON,
                center: true,
                radius: 5,
                hover: "surface-hover",
                role: "button",
                label: "Open in browser",
                help: "Open in browser",
                onPress: () => System.OpenExternal(openUrl),
              },
              [ui.icon("plan-open", { size: CMD_ICON, color: "icon-weak" })],
            ),
          ]
        : []),
    ])
  }

  // A URL the agent (or a subagent) accessed: what it did in plain words,
  // with the full URL behind the link button.
  function webRow(entry: Web, index: number, list: Sub[], textX = STEP_TEXT_X) {
    const id = `web-${entry.id}`
    const running = entry.status === "running"
    const failed = entry.status === "error"
    const meta = [entry.via ? `via ${entry.via}` : "", failed ? "Failed" : ""].filter(Boolean).join(" · ")
    const shown = entry.webKind === "search" ? `Search: ${entry.query}\n${entry.url}` : entry.url
    const content = ui.row({ key: "content", w: "full", h: SUB_ROW_H, gap: 6, align: "center", pl: subTextX(textX) }, [
      running
        ? ui.shimmer(entry.label, { key: "name", size: SUB_TEXT_SIZE, color: "text-base", shrink: true, truncate: true, noWrap: true, mr: 4 })
        : ui.text(entry.label, { key: "name", size: SUB_TEXT_SIZE, color: "text-weak", shrink: true, truncate: true, noWrap: true, mr: 4 }),
      meta ? ui.text(meta, { key: "meta", size: SUB_META_SIZE, color: failed ? "status-danger" : "text-weaker", shrink: true, truncate: true, noWrap: true }) : null,
      ui.spacer(),
      commandButton(id, shown, "URL"),
    ].filter(Boolean))
    return ui.box({ key: id, w: "full" }, [
      ui.col({ key: "stack", w: "full", gap: 0 }, [content, commandPanel(id, shown, textX, entry.url)].filter(Boolean)),
      ...branch(index === 0, index === list.length - 1, textX),
    ])
  }

  // A toggle row: "3 earlier pages" / "Show fewer", or a finished step's
  // folded rows ("3 pages · 1 download", with a chevron).
  function moreRow(more: More, index: number, list: Sub[], textX = STEP_TEXT_X) {
    const text = more.text
    const content = ui.row({ key: "content", w: "full", h: SUB_ROW_H, align: "center", pl: subTextX(textX) }, [
      ui.box(
        {
          key: "more",
          h: SUB_ROW_H - 4,
          px: 4,
          center: true,
          radius: 5,
          hover: "surface-hover",
          role: "button",
          label: more.chevron ? `${more.open ? "Hide" : "Show"} ${text}` : text,
          help: more.chevron ? (more.open ? "Hide" : "Show what this step did") : undefined,
          onPress: more.toggle,
        },
        [
          ui.row({ key: "label", gap: 4, align: "center" }, [
            ui.text(text, { size: SUB_META_SIZE, color: more.chevron ? "text-weak" : "text-weaker" }),
            more.chevron ? ui.icon(more.open ? "plan-chevron-up" : "plan-chevron-down", { size: 12, color: "icon-weaker" }) : null,
          ].filter(Boolean)),
        ],
      ),
      ui.spacer(),
    ])
    return ui.box({ key: `more-${more.id}`, w: "full" }, [content, ...branch(index === 0, index === list.length - 1, textX)])
  }

  function downloadRow(download: Download, index: number, list: Sub[], textX = STEP_TEXT_X) {
    const failed = download.status === "error"
    const done = download.status === "done"
    const percentText = failed ? "Failed" : done ? "100%" : download.percent === null ? "" : `${Math.floor(download.percent)}%`
    // The app's native bar in its accent tone: OpenCode's blue.
    const bar =
      download.percent === null && download.status === "running"
        ? ui.progressBar({ key: "bar", w: SUB_BAR_W, height: SUB_BAR_H, indeterminate: true, tone: "accent", label: download.label })
        : ui.progressBar({
            key: "bar",
            w: SUB_BAR_W,
            height: SUB_BAR_H,
            value: done ? 100 : (download.percent ?? 0),
            max: 100,
            tone: failed ? "danger" : "accent",
            label: download.label,
          })
    const id = `dl-${download.id}`
    const content = ui.row({ key: "content", w: "full", h: SUB_ROW_H, gap: 6, align: "center", pl: subTextX(textX), help: download.detail || undefined }, [
      ui.text(download.label, { size: SUB_TEXT_SIZE, color: "text-weak", shrink: true, truncate: true, noWrap: true, mr: SUB_NAME_GAP - 6 }),
      bar,
      ui.text(percentText, { size: SUB_PERCENT_SIZE, color: failed ? "status-danger" : "text-weak", tabular: true }),
      ui.spacer(),
      commandButton(id, download.command),
    ].filter(Boolean))
    // A box stacks its children: the row (and its command, when shown), with
    // the branch drawn over the indent.
    return ui.box({ key: id, w: "full" }, [
      ui.col({ key: "stack", w: "full", gap: 0 }, [content, commandPanel(id, download.command, textX)].filter(Boolean)),
      ...branch(index === 0, index === list.length - 1, textX),
    ])
  }

  function seconds(ms: number) {
    const s = Math.max(1, Math.round(ms / 1000))
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
  }

  // A subagent as a sub-task: its task, agent type and what it is doing right
  // now. While it runs, the name shimmers (the app's loading effect) instead
  // of showing a spinner. Clicking it opens the subagent's own session.
  function agentRow(subagent: Subagent, index: number, list: Sub[], textX = STEP_TEXT_X) {
    const running = subagent.status === "running"
    const failed = subagent.status === "error"
    const took = subagent.ended && subagent.started ? `in ${seconds(subagent.ended - subagent.started)}` : ""
    const tools = subagent.tools ? `${subagent.tools} tool${subagent.tools === 1 ? "" : "s"}` : ""
    const meta = running
      ? [subagent.agent, subagent.activity].filter(Boolean).join(" · ")
      : [subagent.agent, failed ? subagent.activity || "Failed" : ["Done", took].filter(Boolean).join(" "), tools].filter(Boolean).join(" · ")
    const id = `sa-${subagent.id}`
    const command = running ? subagent.command : ""
    // The name and status open the subagent's session; the ">_" button beside
    // them shows the command it is running.
    const opener = ui.row(
      {
        key: "open",
        grow: 1,
        shrink: true,
        h: SUB_ROW_H,
        gap: 6,
        align: "center",
        radius: 6,
        px: 2,
        hover: "surface-hover",
        role: "button",
        label: `Open subagent: ${subagent.label}`,
        help: "Open this subagent's session",
        onPress: () => {
          Tabs.Open({ sessionId: subagent.id })
        },
      },
      [
        running
          ? ui.shimmer(subagent.label, { key: "name", size: SUB_TEXT_SIZE, color: "text-base", shrink: true, truncate: true, noWrap: true, mr: 4 })
          : ui.text(subagent.label, { key: "name", size: SUB_TEXT_SIZE, color: "text-weak", shrink: true, truncate: true, noWrap: true, mr: 4 }),
        ui.text(meta, { size: SUB_META_SIZE, color: failed ? "status-danger" : "text-weaker", shrink: true, truncate: true, noWrap: true }),
        ui.spacer(),
      ],
    )
    const content = ui.row({ key: "content", w: "full", h: SUB_ROW_H, gap: 6, align: "center", pl: subTextX(textX) - 2 }, [
      opener,
      commandButton(id, command),
    ].filter(Boolean))
    return ui.box({ key: id, w: "full" }, [
      ui.col({ key: "stack", w: "full", gap: 0 }, [content, commandPanel(id, command, textX)].filter(Boolean)),
      ...branch(index === 0, index === list.length - 1, textX),
    ])
  }

  function subRow(sub: Sub, index: number, list: Sub[], textX = STEP_TEXT_X) {
    if (sub.kind === "agent") return agentRow(sub, index, list, textX)
    if (sub.kind === "web") return webRow(sub, index, list, textX)
    if (sub.kind === "more") return moreRow(sub, index, list, textX)
    return downloadRow(sub, index, list, textX)
  }

  // Subagents or downloads still running when no checklist is on screen (the
  // turn ended, or every step is done) keep a small card of their own.
  function backgroundCard(subs: Sub[]) {
    const agents = subs.some((sub) => sub.kind === "agent")
    const files = subs.some((sub) => sub.kind === "download")
    const title = agents && files ? "Working in the background" : agents ? "Subagents working" : "Downloading"
    return frame(title, [
      ui.col({ key: "background", w: "full", px: 16, pt: 10, pb: 10, gap: 0 }, [
        ui.row({ key: "title", w: "full", gap: 12, align: "center", py: 2 }, [
          ui.icon("plan-active", { size: ICON_SIZE, color: "icon-strong", spin: true }),
          ui.text(title, { size: TEXT_SIZE, color: "text-strong" }),
        ]),
        ...subs.map((sub, index, list) => subRow(sub, index, list)),
      ]),
    ])
  }

  type Work = Download | Subagent | Web

  // This turn's work: subagents (oldest first), then downloads, then URLs.
  function subList(sessionId: string): Work[] {
    const agents = [...(subagents.get(sessionId)?.values() ?? [])].sort((a, b) => a.started - b.started)
    const files = [...(downloads.get(sessionId)?.values() ?? [])]
    const pages = [...(web.get(sessionId)?.values() ?? [])]
    return [...agents, ...files, ...pages]
  }

  // With no checklist on screen, only subagents and downloads still running
  // (or just finished) keep a small card. No URL history.
  function backgroundList(sessionId: string): Sub[] {
    const now = Date.now()
    const recent = (sub: Download | Subagent, linger: number) =>
      sub.status === "running" || (sub.finishedAt > 0 && now - sub.finishedAt < linger * 1000)
    const agents = [...(subagents.get(sessionId)?.values() ?? [])].filter((sub) => recent(sub, SUBAGENT_LINGER_S)).sort((a, b) => a.started - b.started)
    const files = [...(downloads.get(sessionId)?.values() ?? [])].filter((sub) => recent(sub, DOWNLOAD_LINGER_S))
    return [...agents, ...files]
  }

  function plural(count: number, one: string, many: string) {
    return `${count} ${count === 1 ? one : many}`
  }

  // "2 subagents · 1 download · 3 pages · 1 search"
  function foldText(work: Work[]) {
    const agents = work.filter((sub) => sub.kind === "agent").length
    const files = work.filter((sub) => sub.kind === "download").length
    const pages = work.filter((sub) => sub.kind === "web" && sub.webKind === "page").length
    const searches = work.filter((sub) => sub.kind === "web" && sub.webKind === "search").length
    const failed = work.filter((sub) => sub.status === "error").length
    return [
      agents ? plural(agents, "subagent", "subagents") : "",
      files ? plural(files, "download", "downloads") : "",
      pages ? plural(pages, "page", "pages") : "",
      searches ? plural(searches, "search", "searches") : "",
      failed ? `${failed} failed` : "",
    ]
      .filter(Boolean)
      .join(" · ")
  }

  // One step's rows, in full: only the newest URLs, older ones behind
  // "N earlier pages".
  function fullRows(sessionId: string, step: string, work: Work[]): Sub[] {
    const others = work.filter((sub) => sub.kind !== "web")
    const pages = work.filter((sub) => sub.kind === "web")
    const key = `${sessionId}\n${step}`
    const hidden = pages.length - WEB_VISIBLE
    if (hidden <= 0) return work
    const open = webExpanded.has(key)
    const more: More = {
      kind: "more",
      id: `earlier-${step}`,
      text: open ? "Show fewer" : plural(hidden, "earlier page", "earlier pages"),
      open,
      chevron: false,
      toggle: () => {
        if (webExpanded.has(key)) webExpanded.delete(key)
        else webExpanded.add(key)
        webChanged.Fire()
      },
    }
    return [...others, more, ...(open ? pages : pages.slice(-WEB_VISIBLE))]
  }

  // A step's rows. A finished step hides them behind its title (click the
  // title to show them), unless something under it is still running.
  function stepRows(sessionId: string, step: string, work: Work[], isCurrent: boolean): { rows: Sub[]; fold: Fold | null } {
    if (!work.length) return { rows: [], fold: null }
    if (isCurrent || work.some((sub) => sub.status === "running")) return { rows: fullRows(sessionId, step, work), fold: null }
    const key = `${sessionId}\n${step}`
    const open = stepsOpen.has(key)
    const fold: Fold = {
      open,
      text: foldText(work),
      toggle: () => {
        if (stepsOpen.has(key)) stepsOpen.delete(key)
        else stepsOpen.add(key)
        webChanged.Fire()
      },
    }
    return { rows: open ? fullRows(sessionId, step, work) : [], fold }
  }

  ctx.AddSlot({
    id: "checklist",
    at: "composer.before",
    order: 1,
    render: (view, props) => {
      const sessionId = props.sessionId
      if (!sessionId || props.draft) return null
      if (props.directory) directories.set(sessionId, props.directory)

      if (!plans.has(sessionId)) {
        if (!requested.has(sessionId)) {
          requested.add(sessionId)
          task.defer(() => fetchPlan(sessionId, props.directory))
        }
        return null
      }

      const work = subList(sessionId)
      const dlVersion = `${downloadsChanged.Version()}.${subagentsChanged.Version()}.${webChanged.Version()}`
      // After the turn, only work still running keeps a card: no URL history.
      const background = backgroundList(sessionId)
      const fallback = () =>
        background.length
          ? view.Memo(`background:${sessionId}`, `${view.dark}:${dlVersion}:${changed.Version()}`, () => backgroundCard(background))
          : null

      const plan = plans.get(sessionId)
      if (!plan) return fallback()
      if (dismissed.get(sessionId) === plan.updated) return fallback()

      // Hide once the turn is over and the reply has been printed.
      if (!isActive(Sessions.Get(sessionId))) return fallback()

      // No steps yet: show "Planning…" until the agent sends them.
      if (plan.placeholder) {
        return view.Memo(
          `planning:${sessionId}`,
          `${plan.updated}:${view.dark}:${changed.Version()}:${dlVersion}`,
          () => planningCard(sessionId, work),
        )
      }

      // A finished list (every step done or cancelled) stays on screen while
      // the agent writes its reply; it closes with the turn (above).

      const isCollapsed = collapsed.has(sessionId)
      const dark = view.dark
      return view.Memo(
        `plan:${sessionId}`,
        `${plan.updated}:${isCollapsed}:${dark}:${changed.Version()}:${dlVersion}`,
        () => card(sessionId, plan, isCollapsed, dark, work),
      )
    },
  })
})
