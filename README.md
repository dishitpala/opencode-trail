# Trail

**See what your OpenCode agent is doing, live.**

Trail is an OpenCode plugin. It puts a live card above the composer in OpenCode Desktop with the agent's plan, the step it's on, and everything running under that step: downloads, subagents and the web pages it reads.

![Trail: the real card above the composer in OpenCode Desktop, tilted back on a blue glow](docs/hero.png)

## Features

- **Live step list.** The agent writes its plan with the `plan_update` tool, and the card follows it: a shimmer while it plans, the current step highlighted, finished steps greyed and ticked, and a "3 of 7 done" count in the header.
- **Downloads with progress.** Downloads from the built-in `download` tool or from `curl`, `wget`, `git clone`, `pip`, `rsync` and similar commands show as rows with a progress bar, size and speed. Failed downloads say so.
- **Subagents.** Each subagent gets a row showing what it's doing right now. Its downloads and pages show too, marked with the subagent's name.
- **Web pages.** Every page the agent reads, search it runs or URL it requests becomes a row, with a button to open it in your browser.
- **Plain-English commands.** Shell commands show as short descriptions such as "Checking the Node.js version". The model writes the description itself; the `>_` button shows the real command, with a copy button.
- **Tidy by default.** Rows sit under the step that started them. A finished step folds its rows behind its title, and clicking the title opens them again. The card can be collapsed to show only the step in progress.
- **Remembers follow-ups.** If you send a follow-up message before the plan is finished, the card keeps its steps, rows and open or closed titles.
- **Nudges forgetful models.** Some models, local ones especially, only update the plan at the start and at the end, so the card looks stuck. After 4 tool calls with no update, Trail adds a short reminder to the tool result naming the step still in progress. Models that update as they go never see it.

The card stays open while the agent works, including after the last step is done, and closes when the turn ends.

### Screenshot

The image at the top uses this unedited screenshot of Trail during a real task:

![Unedited screenshot of the Trail card in OpenCode Desktop](docs/screenshot.png)

## Requirements

- OpenCode **2.6** or newer. It uses the V2 plugin API; OpenCode 1.x can't load it.
- **OpenCode Desktop** to see the card. The server half also runs on its own, for example on a remote machine you connect Desktop to.

## Install

1. Clone it into your OpenCode plugins folder:

   ```sh
   git clone https://github.com/dishitpala/opencode-trail ~/.config/opencode/plugins/opencode-trail
   ```

2. Restart OpenCode, or wait a moment: the server reloads plugins on its own.
3. In Desktop, go to **Settings › Extensions › Plugins**, then turn on and approve **Trail**.

To update later, run `git -C ~/.config/opencode/plugins/opencode-trail pull`.

No configuration is needed. Leave `experimental.todo` off in `opencode.json` so the agent uses `plan_update` instead of the built-in todo list.

## Install with AI

Paste this into OpenCode, or any coding agent with shell access, on the machine that runs your OpenCode server.

```text
Install the OpenCode plugin "Trail" (id: opencode-trail) from https://github.com/dishitpala/opencode-trail

1. Run `opencode --version`. Trail needs OpenCode 2.6 or newer. If it's older, stop and tell me.
2. Clone the repo to ~/.config/opencode/plugins/opencode-trail, so that server.js,
   package.json and the gui/ folder are directly inside it.
3. If ~/.config/opencode/plugins/opencode-trail already exists, show me what's there and
   ask before replacing it. If an old ~/.config/opencode/plugins/plan-checklist folder
   exists, ask me before removing it, so the plugin doesn't load twice.
4. Check opencode.json (in ~/.config/opencode/). If "experimental.todo" is true, tell me:
   it should be off so the agent uses Trail's plan_update tool. Don't change anything else.
5. Wait a few seconds for the server to load the plugin, then run:
   opencode api post /api/rpc/opencode-trail/get --data '{"input":{"sessionID":"test"}}'
   It should print {"output":{"plan":null}}. If it doesn't, look for "opencode-trail" in
   ~/.local/share/opencode/log/opencode.log and tell me what went wrong.
6. Finish by telling me to open OpenCode Desktop, go to Settings › Extensions › Plugins,
   then turn on and approve "Trail".
```

If OpenCode Desktop connects to a server on another machine, run the prompt on that machine.

## How it works

| File | What it does |
|---|---|
| `server.js` | Adds the `plan_update` tool, saves each session's plan, and serves the card's data over the `opencode-trail` RPC. |
| `downloads.js` | The `download` tool, and a watcher that reads progress from download commands run in the shell. |
| `subagents.js` | Follows subagents and the tool each one is running. |
| `web.js` | Records the pages, searches and URLs the agent accesses. |
| `explain.js` | Adds an optional `description` field to the shell tool, so the model explains each command. |
| `commands.js` | Splits shell commands into parts and describes them when the model didn't. |
| `steps.js` | Remembers which step was running, so each row goes under the right one. |
| `nudge.js` | The reminder for models that stop updating the plan. |
| `gui/` | The Desktop card, drawn in the `composer.before` slot. |

### RPC

`POST /api/rpc/opencode-trail/<method>` with `{"input": {"sessionID": "…"}}`:

| Method | Returns |
|---|---|
| `get` | `{ plan: { items, updated } \| null }` |
| `clear` | `{}` |
| `downloads` | `{ downloads }` |
| `subagents` | `{ subagents }` |
| `web` | `{ web }` |

Live updates are published as `rpc.opencode-trail.updated`, `.download`, `.subagent` and `.web` events.

## Notes

- The GUI plugin API in OpenCode Desktop is experimental and may change between releases. Trail targets GUI contract `1.22`.
- After changing anything in `gui/`, reload **Trail** in Settings › Extensions › Plugins. Changes to the server files take effect straight away.

## License

[MIT](LICENSE)
