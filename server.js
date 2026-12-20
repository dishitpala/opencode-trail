// opencode-trail: server half.
//
// Adds a `plan_update` tool the agent calls with its full step list (like a
// todo list). The list is saved per session in plugin storage and published
// through the `opencode-trail` RPC so the Desktop GUI half can draw it as a
// live checklist above the composer.
//
// RPC (POST /api/rpc/opencode-trail/<method>):
//   get   { sessionID }  -> { plan: { items, updated } | null }
//   clear { sessionID }  -> {}
// Event: rpc.opencode-trail.updated { sessionID, plan }
//
// Download progress lives in ./downloads.js (download tool + shell watcher):
//   downloads { sessionID } -> { downloads }
// Event: rpc.opencode-trail.download { sessionID, download }

import { DOWNLOAD_GUIDANCE, DOWNLOAD_TOOL, downloadTool, listDownloads, startShellWatcher } from "./downloads.js"
// Subagent progress lives in ./subagents.js:
//   subagents { sessionID } -> { subagents }
// Event: rpc.opencode-trail.subagent { sessionID, subagent }
import { startSubagentWatcher, visibleSubagents } from "./subagents.js"
// URLs the agent accesses live in ./web.js:
//   web { sessionID } -> { web }
// Event: rpc.opencode-trail.web { sessionID, web }
import { clearWeb, listWeb, startWebWatcher } from "./web.js"
// The model's own plain-English description of each shell command.
import { addShellDescriptions } from "./explain.js"
// Sub-rows remember the step that was running when they started.
import { noteStep } from "./steps.js"
// Reminds models that forget to update the checklist as they work.
import { addNudges, resetNudge } from "./nudge.js"

const RPC_ID = "opencode-trail"
const TOOL_NAME = "plan_update"
const STATUSES = ["pending", "in_progress", "completed", "cancelled"]
const MAX_ITEMS = 50
const MAX_CONTENT = 300

// Shared across plugin instances (one per location) in this server process,
// so a GUI call routed to any location still sees the latest plan.
const cache = (globalThis.__opencodeTrailCache ??= new Map())
// Steps of a finished or interrupted task, per session, kept until the
// agent's first plan_update of the next task (to drop any it carries over).
const flushed = (globalThis.__opencodeTrailFlushed ??= new Map())

const OBJECT = { type: "object", additionalProperties: true }

const DESCRIPTION = `Show the user a live checklist of the steps you are working through. The OpenCode app draws it above the message box and updates it as you go.

Call it at the START of EVERY turn, before any other tool and before answering, for every user message: multi-step tasks, small fixes and plain questions alike. For a simple request one or two items is fine (e.g. "Answer the question", or "Make the change", "Verify it").

Rules:
- Send the WHOLE list every call; it replaces the previous one.
- On a new message: if your current list still has unfinished steps (pending or in_progress), keep it and add the new steps after them. If every step is already completed or cancelled, start a fresh list with only the new steps. If a list grows past ~12 items, drop the oldest finished ones.
- Keep exactly one item "in_progress" while you work. Mark an item "completed" as soon as it is done, not in batches, then set the next one "in_progress".
- Only mark an item completed when it is actually finished. If something blocks it, keep it in_progress and add an item for the blocker.
- Use "cancelled" for steps that turned out to be unnecessary.
- Keep each item short (under ~10 words), in imperative form, e.g. "Add data sync and scrubbing".`

const GUIDANCE = `For EVERY user message, first call ${TOOL_NAME} with the steps you will take (one or two items is fine for simple requests), before any other tool call or answer. Each task gets its own checklist: when the user sends a new message after you finished or were interrupted, start a fresh list with only the steps for what you will do now (after an interruption, list the work that remains, not the steps already done). Only when the user sends a message while you are still working on a task, keep your current list and add the new steps after it. Keep exactly one item in_progress while you work and update it as each step completes; mark the last item completed before your final reply. The user sees it as a live checklist.`

// The moment a message is sent the card shows "Planning…" (an empty plan
// flagged as a placeholder) until the agent sends its own steps. Only when
// the message arrives while the agent is still working (the session is busy)
// does the current checklist stay instead (flagged followUp), so the agent
// adds the new steps to it. A finished or interrupted task never carries
// over. The user's message text is never shown.

// Is the session still working? Its info records when it last went busy and
// idle; the prompt hook runs before the new message starts work.
function isBusy(info) {
  const time = info?.time
  if (!time || typeof time.busy !== "number") return false
  return time.busy > (typeof time.idle === "number" ? time.idle : 0)
}

// First plan_update after a flush: drop finished steps copied from the
// previous task (the model sees its old list in history).
function dropCarried(sessionID, items) {
  const old = flushed.get(sessionID)
  flushed.delete(sessionID)
  if (!old?.length) return { items, dropped: 0 }
  const done = new Set(old.filter((item) => item.status === "completed").map((item) => item.content.toLowerCase()))
  const kept = items.filter((item) => !(item.status === "completed" && done.has(item.content.toLowerCase())))
  if (!kept.length) return { items, dropped: 0 }
  return { items: kept, dropped: items.length - kept.length }
}

function normalizeItems(raw) {
  if (!Array.isArray(raw)) return null
  const items = []
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    if (!entry || typeof entry !== "object") continue
    const content = typeof entry.content === "string" ? entry.content.trim().slice(0, MAX_CONTENT) : ""
    if (!content) continue
    const status = STATUSES.includes(entry.status) ? entry.status : "pending"
    items.push({ content, status })
  }
  return items
}

function normalizePlan(raw) {
  if (!raw || typeof raw !== "object") return null
  const items = normalizeItems(raw.items)
  if (!items) return null
  const plan = { items, updated: typeof raw.updated === "number" ? raw.updated : 0 }
  if (raw.placeholder === true) plan.placeholder = true
  if (raw.followUp === true) plan.followUp = true
  return plan
}

function summary(items) {
  if (!items.length) return "Checklist cleared."
  const done = items.filter((item) => item.status === "completed").length
  const active = items.find((item) => item.status === "in_progress")
  const parts = [`Checklist updated: ${done}/${items.length} completed.`]
  if (active) parts.push(`In progress: ${active.content}.`)
  const inProgress = items.filter((item) => item.status === "in_progress").length
  if (inProgress > 1) parts.push(`Note: ${inProgress} items are in_progress; keep exactly one.`)
  const open = items.filter((item) => item.status === "pending" || item.status === "in_progress").length
  if (open && !active) parts.push("No item is in_progress; mark the one you are working on.")
  return parts.join(" ")
}

export default {
  id: "opencode-trail",
  async setup(ctx) {
    const storageKey = (sessionID) => `plan/${sessionID}`
    let rpc = null

    async function load(sessionID) {
      if (cache.has(sessionID)) return cache.get(sessionID)
      let stored
      try {
        stored = await ctx.storage.get(storageKey(sessionID))
      } catch {
        stored = undefined
      }
      const plan = normalizePlan(stored)
      if (plan) cache.set(sessionID, plan)
      noteStep(sessionID, plan)
      return plan
    }

    async function save(sessionID, plan) {
      if (plan) cache.set(sessionID, plan)
      else cache.delete(sessionID)
      noteStep(sessionID, plan)
      try {
        if (plan) await ctx.storage.set(storageKey(sessionID), plan)
        else await ctx.storage.remove(storageKey(sessionID))
      } catch (error) {
        console.error("[opencode-trail] storage failed", error)
      }
      try {
        await rpc?.events.emit("updated", { sessionID, plan: plan ?? null })
      } catch (error) {
        console.error("[opencode-trail] emit failed", error)
      }
    }

    const tools = await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: DESCRIPTION,
        input: {
          type: "object",
          properties: {
            items: {
              type: "array",
              description: "The full checklist, in order. Replaces the previous list. Send [] to clear it.",
              items: {
                type: "object",
                properties: {
                  content: { type: "string", description: "Short imperative step, e.g. \"Scaffold repo and CLI core\"" },
                  status: { type: "string", enum: STATUSES },
                },
                required: ["content", "status"],
                additionalProperties: false,
              },
            },
          },
          required: ["items"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input, call) {
          const given = normalizeItems(input?.items)
          if (!given) throw new Error("items must be an array of { content, status }")
          const { items, dropped } = dropCarried(call.sessionID, given)
          const plan = items.length ? { items, updated: Date.now() } : null
          resetNudge(call.sessionID)
          await save(call.sessionID, plan)
          const note = dropped
            ? ` Removed ${dropped} finished step${dropped === 1 ? "" : "s"} from the previous task: a new task starts a fresh checklist; don't include them again.`
            : ""
          return { content: summary(items) + note, metadata: { opencodeTrail: plan } }
        },
      })
      editor.add(downloadTool(ctx))
    })

    rpc = await ctx.rpc.register(
      {
        id: RPC_ID,
        methods: {
          get: { input: OBJECT, output: OBJECT },
          clear: { input: OBJECT, output: OBJECT },
          downloads: { input: OBJECT, output: OBJECT },
          subagents: { input: OBJECT, output: OBJECT },
          web: { input: OBJECT, output: OBJECT },
        },
        events: {
          updated: { schema: OBJECT },
          download: { schema: OBJECT },
          subagent: { schema: OBJECT },
          web: { schema: OBJECT },
        },
      },
      {
        get: async (input) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          if (!sessionID) return { plan: null }
          return { plan: (await load(sessionID)) ?? null }
        },
        clear: async (input) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          if (sessionID) await save(sessionID, null)
          return {}
        },
        downloads: async (input) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          return { downloads: sessionID ? listDownloads(sessionID) : [] }
        },
        subagents: async (input) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          return { subagents: sessionID ? visibleSubagents(sessionID) : [] }
        },
        web: async (input) => {
          const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
          return { web: sessionID ? listWeb(sessionID) : [] }
        },
      },
    )

    // Remind the model when its checklist goes stale.
    let stopNudges = { dispose: async () => {} }
    try {
      stopNudges = await addNudges(ctx, load)
    } catch (error) {
      console.error("[opencode-trail] reminders unavailable", error)
    }

    // Let the model say what each shell command does, in plain words.
    let stopExplain = async () => {}
    try {
      stopExplain = await addShellDescriptions(ctx)
    } catch (error) {
      console.error("[opencode-trail] shell descriptions unavailable", error)
    }

    // Watch shell commands that download and report their progress.
    const stopWatcher = startShellWatcher(ctx, (payload) => rpc.events.emit("download", payload))
    // Follow the subagents a session starts.
    const stopSubagents = startSubagentWatcher(ctx, (payload) => rpc.events.emit("subagent", payload))
    // List the URLs the agent and its subagents access.
    const stopWeb = startWebWatcher(ctx, (payload) => rpc.events.emit("web", payload))

    // A new message shows the card right away, even before the model calls
    // plan_update: the current checklist when the agent is still working on
    // it, otherwise "Planning…" (a finished or interrupted task is flushed).
    // The agent's next plan_update call replaces either.
    const promptHook = await ctx.session.hook("prompt", async (event) => {
      try {
        const sessionID = event?.sessionID
        if (typeof sessionID !== "string" || !sessionID) return
        const current = await load(sessionID)
        let busy = false
        try {
          const result = await ctx.session.get({ sessionID })
          busy = isBusy(result?.data ?? result)
        } catch {
          busy = false
        }
        const unfinished = current?.items?.some((item) => item.status === "pending" || item.status === "in_progress")
        if (busy && current && !current.placeholder && unfinished) {
          flushed.delete(sessionID)
          // The checklist carries on, and so do the URLs under its steps.
          const { followUp: _old, ...rest } = current
          await save(sessionID, { ...rest, updated: Date.now(), followUp: true })
        } else {
          clearWeb(sessionID) // a fresh checklist starts with an empty URL list
          if (current?.items?.length && !current.placeholder) flushed.set(sessionID, current.items)
          else flushed.delete(sessionID)
          if (flushed.size > 500) flushed.delete(flushed.keys().next().value)
          await save(sessionID, { items: [], updated: Date.now(), placeholder: true })
        }
      } catch (error) {
        console.error("[opencode-trail] placeholder failed", error)
      }
    })

    // Static guidance (kept constant so prompt caching is unaffected), only
    // for agents that actually have the tool.
    const hook = await ctx.session.hook("context", (event) => {
      if (event.tools?.[TOOL_NAME]) event.system.push({ type: "text", text: GUIDANCE })
      if (event.tools?.[DOWNLOAD_TOOL]) event.system.push({ type: "text", text: DOWNLOAD_GUIDANCE })
    })

    return async () => {
      stopWatcher()
      stopSubagents()
      stopWeb()
      await stopExplain()
      await stopNudges.dispose()
      await hook.dispose()
      await promptHook.dispose()
      await rpc.dispose()
      await tools.dispose()
    }
  },
}
