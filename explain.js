// opencode-trail: the model explains its own shell commands.
//
// Adds an optional `description` field to the shell tool, which the model
// fills with a few plain words ("Copying the build to the server"). The
// checklist shows that instead of guessing from the command; when it's
// missing, ./commands.js still describes the command itself.
//
// The shell tool's input is an Effect schema, so the field is added with
// mapFields; the executor ignores it.

const FIELD_HELP =
  "Always include. What this command does, in 3-8 plain words for someone who doesn't read code, " +
  'e.g. "Downloading the Llama model", "Copying the build to the server", "Checking the server is up". ' +
  "Shown to the user in the checklist."
const SHELL_TOOLS = ["shell", "bash"]
const MAX = 2000

const state = (globalThis.__opencodeTrailExplain ??= {
  byCommand: new Map(), // command text -> description (newest last)
})

function clean(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "")
    .slice(0, 80)
}

export function rememberDescription(command, description) {
  const key = String(command ?? "").trim()
  const text = clean(description)
  if (!key || !text) return
  state.byCommand.delete(key)
  state.byCommand.set(key, text)
  if (state.byCommand.size > MAX) state.byCommand.delete(state.byCommand.keys().next().value)
}

// The model's own description of a command, or "".
export function descriptionFor(command, input) {
  const own = clean(input?.description)
  if (own) return own
  return state.byCommand.get(String(command ?? "").trim()) ?? ""
}

// Adds the field to the shell tool and remembers each description as the
// command starts. Returns a cleanup function.
export async function addShellDescriptions(ctx) {
  // Loaded here, not at the top: if it's missing, only this feature is lost.
  const { Schema } = await import("effect")
  const transform = await ctx.tool.transform((editor) => {
    for (const id of SHELL_TOOLS) {
      const tool = editor.get(id)
      if (!tool?.input || typeof tool.input.mapFields !== "function") continue
      if (tool.input.fields?.description) continue
      editor.update(id, (draft) => {
        draft.input = tool.input.mapFields((fields) => ({
          ...fields,
          description: Schema.optional(Schema.String.annotate({ description: FIELD_HELP })),
        }))
      })
    }
  })
  const hook = await ctx.tool.hook("execute.before", (event) => {
    const name = String(event?.tool ?? event?.name ?? "").toLowerCase()
    if (!SHELL_TOOLS.includes(name)) return
    rememberDescription(event.input?.command, event.input?.description)
  })
  return async () => {
    await hook.dispose()
    await transform.dispose()
  }
}
