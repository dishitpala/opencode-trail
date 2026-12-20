// opencode-trail: which step is running.
//
// Each sub-row (subagent, download, URL) is tagged with the step that was
// in progress when it started, so the card can keep it under that step
// instead of moving it along to whichever step runs next.

const state = (globalThis.__opencodeTrailSteps ??= { current: new Map() }) // root session id -> step text

// Called whenever a session's checklist is saved or loaded.
export function noteStep(sessionID, plan) {
  if (typeof sessionID !== "string" || !sessionID) return
  const item = plan?.items?.find?.((entry) => entry.status === "in_progress")
  if (item?.content) state.current.set(sessionID, String(item.content))
  else state.current.delete(sessionID)
}

// The step running now in a top-level session, or "" when none is.
export function stepOf(rootSessionID) {
  return state.current.get(rootSessionID) ?? ""
}
