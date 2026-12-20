// opencode-trail: remind the model to keep its checklist current.
//
// Some models (local ones especially) call plan_update once at the start and
// once at the end, so the card sits on the first step and then jumps to done.
// After every few tool calls with no plan_update, this adds a short reminder
// to the tool's result, naming the step still shown as in progress. Models
// that update as they go never see it.

const EVERY = 4 // tool calls without a plan_update before a reminder (and between reminders)
const SKIP = new Set(["question", "plan_update"])

const state = (globalThis.__opencodeTrailNudge ??= {
  calls: new Map(), // sessionID -> tool calls since the last plan_update
})

// plan_update was called: start counting again.
export function resetNudge(sessionID) {
  state.calls.delete(sessionID)
}

function reminder(plan, calls) {
  const active = plan.items.find((item) => item.status === "in_progress")
  const next = plan.items.find((item) => item.status === "pending")
  const done = plan.items.filter((item) => item.status === "completed").length
  const where = `The user's checklist shows ${done} of ${plan.items.length} steps done`
  if (active) {
    return (
      `[Checklist reminder] ${where}, with "${active.content}" in progress, and it hasn't been updated in ${calls} tool calls. ` +
      `If "${active.content}" is finished, call plan_update now: mark it completed and set ${next ? `"${next.content}"` : "the next step"} in_progress. ` +
      `Update it each time a step finishes, not only at the end.`
    )
  }
  return (
    `[Checklist reminder] ${where}, and no step is in progress. ` +
    `Call plan_update now and mark the step you are working on as in_progress.`
  )
}

// Adds the reminder to a finished tool call's result when the plan is stale.
// getPlan(sessionID) returns the session's current plan (or null).
export async function addNudges(ctx, getPlan) {
  return ctx.tool.hook("execute.after", async (event) => {
    try {
      const sessionID = event?.sessionID
      const tool = String(event?.tool ?? "")
      if (typeof sessionID !== "string" || SKIP.has(tool)) return
      if (event.status !== "completed" && event.status !== "error") return
      const plan = await getPlan(sessionID)
      const open = plan?.items?.some((item) => item.status === "pending" || item.status === "in_progress")
      if (!plan || plan.placeholder || !open) return

      const calls = (state.calls.get(sessionID) ?? 0) + 1
      state.calls.set(sessionID, calls)
      if (state.calls.size > 500) state.calls.delete(state.calls.keys().next().value)
      if (calls % EVERY !== 0) return

      const text = reminder(plan, calls)
      const result = event.result
      if (!result || typeof result !== "object") return
      const parts = Array.isArray(result.content) ? result.content : []
      event.result = { ...result, content: [...parts, { type: "text", text }] }
    } catch (error) {
      console.error("[opencode-trail] reminder failed", error)
    }
  })
}
