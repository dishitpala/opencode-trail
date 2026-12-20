// opencode-trail: download progress (server side).
//
// Two sources feed the Desktop "downloads" card:
//   1. The `download` tool: the plugin downloads the file itself, so it knows
//      the exact bytes, total size and speed.
//   2. Shell commands that download (curl, wget, git clone, docker pull, pip,
//      npm, ollama pull, hf download, ...): the plugin reads the command's
//      live output file and picks up the progress it prints. Commands that
//      print no percentage show a "working" bar without a number.
//
// RPC method: downloads { sessionID } -> { downloads: Download[] }
// Event:      rpc.opencode-trail.download { sessionID, download }
//
// Download = { id, sessionID, label, source: "tool"|"shell", percent: number|null,
//              detail: string, command: string, status: "running"|"done"|"error", updated }
// label is plain English ("Cloning python/cpython"); command is what really ran.

import { open, rename, rm, stat, mkdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { homedir } from "node:os"
import { commandParts, describeCommandPart } from "./commands.js"
import { descriptionFor } from "./explain.js"
import { stepOf } from "./steps.js"
import { rootSession, stepForSession } from "./subagents.js"

const MAX_COMMAND = 4000 // the real command, shown on demand in the GUI

export const DOWNLOAD_TOOL = "download"

const EMIT_INTERVAL_MS = 250 // at most 4 updates a second per download
const SHELL_POLL_MS = 500
const TAIL_BYTES = 16384
const KEEP_FINISHED_MS = 3000 // finished downloads linger briefly, then go
const MAX_WATCH_MS = 6 * 60 * 60 * 1000

export const DOWNLOAD_DESCRIPTION = `Download a file from an HTTP(S) URL to a path on disk. The user sees a live progress bar (percent, size and speed) in the OpenCode app while it runs.

Prefer this over curl or wget for fetching files (datasets, binaries, archives, model weights, installers). Relative paths resolve against the session's working directory. Missing parent directories are created. The file is written to "<path>.part" and renamed when complete.`

export const DOWNLOAD_GUIDANCE = `To download a file from a URL, use the ${DOWNLOAD_TOOL} tool instead of curl or wget so the user sees a live progress bar. If you must use curl or wget, save to a file (-o / -O) rather than piping the download.`

// ---- shared state (one per server process, across plugin instances) -------

const state = (globalThis.__opencodeTrailDownloads ??= {
  sessions: new Map(), // sessionID -> Map<id, Download>
  watched: new Set(), // shell ids already being watched
  emitters: new Set(), // emit functions from live plugin instances
  lastEmit: new Map(), // id -> time of last emit
})

function emit(download, force = false) {
  const now = Date.now()
  if (!force && now - (state.lastEmit.get(download.id) ?? 0) < EMIT_INTERVAL_MS) return
  state.lastEmit.set(download.id, now)
  const send = state.emitters.values().next().value
  if (!send) return
  Promise.resolve(send({ sessionID: download.sessionID, download: { ...download } })).catch(() => {})
}

function put(download, force = false) {
  download.updated = Date.now()
  let session = state.sessions.get(download.sessionID)
  if (!session) state.sessions.set(download.sessionID, (session = new Map()))
  session.set(download.id, download)
  emit(download, force)
}

function finish(download, status, detail) {
  download.status = status
  if (detail !== undefined) download.detail = detail
  if (status === "done" && download.percent !== null) download.percent = 100
  put(download, true)
  setTimeout(() => {
    state.sessions.get(download.sessionID)?.delete(download.id)
    state.lastEmit.delete(download.id)
  }, KEEP_FINISHED_MS)
}

export function listDownloads(sessionID) {
  const session = state.sessions.get(sessionID)
  return session ? [...session.values()].map((d) => ({ ...d })) : []
}

// ---- formatting --------------------------------------------------------------

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

function oneLine(text, max = 70) {
  const line = String(text).replace(/\s+/g, " ").trim()
  return line.length > max ? line.slice(0, max - 1).trimEnd() + "…" : line
}

// ---- 1. the download tool ------------------------------------------------------

async function sessionDirectory(ctx, sessionID) {
  try {
    const result = await ctx.session.get({ sessionID })
    const info = result?.data ?? result
    const dir = info?.location?.directory ?? info?.directory
    if (typeof dir === "string" && dir) return dir
  } catch {
    // fall back below
  }
  return ctx.location?.directory || process.cwd()
}

export function downloadTool(ctx) {
  return {
    name: DOWNLOAD_TOOL,
    description: DOWNLOAD_DESCRIPTION,
    input: {
      type: "object",
      properties: {
        url: { type: "string", description: "HTTP or HTTPS URL to download." },
        path: { type: "string", description: "Where to save the file. Relative to the session's working directory." },
        overwrite: { type: "boolean", description: "Replace the file if it already exists. Defaults to false." },
      },
      required: ["url", "path"],
      additionalProperties: false,
    },
    options: { codemode: false },
    async execute(input, call) {
      const url = String(input?.url ?? "")
      if (!/^https?:\/\//i.test(url)) throw new Error("url must start with http:// or https://")
      const base = await sessionDirectory(ctx, call.sessionID)
      const target = isAbsolute(String(input.path)) ? String(input.path) : resolve(base, String(input.path))

      await ctx.permission.assert({
        sessionID: call.sessionID,
        agent: call.agent,
        source: { type: "tool", messageID: call.messageID, id: call.id },
        action: "edit",
        resources: [target],
        save: [target],
        metadata: { url },
      })

      if (!input.overwrite) {
        const exists = await stat(target).then(() => true, () => false)
        if (exists) throw new Error(`${target} already exists. Pass overwrite: true to replace it.`)
      }

      const download = {
        id: `dl_${call.id}`,
        sessionID: rootSession(call.sessionID),
        step: stepForSession(call.sessionID),
        label: `Downloading ${basename(target)}`,
        source: "tool",
        percent: null,
        detail: "Connecting…",
        command: `download ${url} → ${target}`,
        status: "running",
        updated: Date.now(),
      }
      put(download, true)

      const partial = `${target}.part`
      let file = null
      try {
        const response = await fetch(url, { signal: call.signal, redirect: "follow" })
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
        const total = Number(response.headers.get("content-length")) || 0

        await mkdir(dirname(target), { recursive: true })
        file = await open(partial, "w")

        let received = 0
        let speed = 0
        let lastBytes = 0
        let lastTime = Date.now()
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await file.write(value)
          received += value.byteLength

          const now = Date.now()
          if (now - lastTime >= EMIT_INTERVAL_MS) {
            const instant = ((received - lastBytes) * 1000) / (now - lastTime)
            speed = speed ? speed * 0.7 + instant * 0.3 : instant
            lastBytes = received
            lastTime = now
          }
          download.percent = total ? Math.min(100, (received / total) * 100) : null
          download.detail = [
            total ? `${formatBytes(received)} of ${formatBytes(total)}` : formatBytes(received),
            speed ? `${formatBytes(speed)}/s` : "",
          ]
            .filter(Boolean)
            .join(" · ")
          put(download)
        }
        await file.close()
        file = null
        await rename(partial, target)

        finish(download, "done", `${formatBytes(received)} downloaded`)
        return {
          content: `Downloaded ${url} to ${target} (${formatBytes(received)}).`,
          metadata: { path: target, bytes: received },
        }
      } catch (error) {
        if (file) await file.close().catch(() => {})
        await rm(partial, { force: true }).catch(() => {})
        const aborted = call.signal?.aborted
        finish(download, "error", aborted ? "Stopped" : oneLine(error?.message ?? error, 90))
        throw error
      }
    },
  }
}

// ---- 2. shell commands that download ---------------------------------------

// Commands (or parts of a command) that usually download something.
const DOWNLOAD_COMMANDS = [
  /\bcurl\b/,
  /\bwget\b/,
  /\baria2c\b/,
  /\bgit\s+(clone|fetch|pull|lfs\s+(pull|fetch))\b/,
  /\b(docker|podman)\s+(pull|image\s+pull)\b/,
  /\b(pip3?|uv\s+pip|pipx)\s+install\b/,
  /\buv\s+(sync|add|tool\s+install)\b/,
  /\b(npm|pnpm|yarn|bun)\s+(install|i|add|ci)\b/,
  /\bbrew\s+(install|upgrade|fetch)\b/,
  /\bollama\s+pull\b/,
  /\b(huggingface-cli|hf)\s+download\b/,
  /\b(apt|apt-get|dnf|yum)\s+(install|upgrade)\b/,
  /\bcargo\s+(install|fetch)\b/,
  /\bgo\s+(mod\s+download|install|get)\b/,
  /\b(rsync|scp)\b/,
]

// The part of a command line that downloads, split the way the shell does
// (quotes, subshells, $(…), bash -c and heredocs handled).
export function downloadPart(command) {
  for (const { program, args, text } of commandParts(command)) {
    // Only the program being run counts, so `echo "use curl"` or a folder
    // named "curl" (mkdir -p x/curl) isn't taken for a download.
    const bare = [program, ...args].join(" ")
    if (DOWNLOAD_COMMANDS.some((re) => re.exec(bare)?.index === 0)) return text
  }
  return null
}

// The command in plain English: "Cloning python/cpython", "Installing requests", …
function shellLabel(part) {
  return oneLine(describeCommandPart(part), 60)
}

const SIZE = String.raw`\d+(?:\.\d+)?\s?(?:[kKMGT]i?B?|B)`
const PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s?%/g
const PAIR_RE = new RegExp(`(${SIZE})\\s*/\\s*(${SIZE})`)
const SPEED_RE = new RegExp(`(${SIZE}|\\d+(?:\\.\\d+)?\\s?[kKMGT])\\s?/s\\b`)
// curl's meter: "% Total % Received % Xferd Average Dload Upload ..."
const CURL_RE = /^\s*(\d{1,3})\s+([\d.]+[kMGT]?)\s+(\d{1,3})\s+([\d.]+[kMGT]?)\s+\d+\s+[\d.]+[kMGT]?\s+([\d.]+[kMGT]?)\s/

// curl prints sizes like "16366", "320k", "10.0M" (powers of 1024).
function curlBytes(text) {
  const match = String(text).match(/^([\d.]+)([kMGT]?)$/)
  if (!match) return 0
  const power = { "": 0, k: 1, M: 2, G: 3, T: 4 }[match[2]]
  return Number(match[1]) * 1024 ** power
}

// Progress from the end of a command's output.
export function parseProgress(tail) {
  const lines = tail
    .split(/\r|\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .slice(-12)
    .reverse()
  for (const line of lines) {
    const curl = line.match(CURL_RE)
    if (curl) {
      const total = curlBytes(curl[2])
      if (!total) return { percent: null, detail: "" } // header row before the size is known
      const speed = curlBytes(curl[5])
      const detail = [`${formatBytes(curlBytes(curl[4]))} of ${formatBytes(total)}`, speed ? `${formatBytes(speed)}/s` : ""]
        .filter(Boolean)
        .join(" · ")
      return { percent: Number(curl[1]), detail }
    }
    const percents = [...line.matchAll(PERCENT_RE)].map((m) => Number(m[1])).filter((n) => n >= 0 && n <= 100)
    if (percents.length) {
      const pair = line.match(PAIR_RE)
      const speed = line.match(SPEED_RE)
      const detail = [pair ? `${pair[1]} of ${pair[2]}` : "", speed ? `${speed[0]}` : ""].filter(Boolean).join(" · ")
      return { percent: percents[percents.length - 1], detail }
    }
  }
  return null
}

async function readTail(file) {
  let handle
  try {
    handle = await open(file, "r")
    const { size } = await handle.stat()
    const length = Math.min(size, TAIL_BYTES)
    if (!length) return ""
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, size - length)
    return buffer.toString("utf8")
  } catch {
    return ""
  } finally {
    await handle?.close().catch(() => {})
  }
}

// ---- curl/wget: watch the file on disk -------------------------------------
// When curl or wget runs silently (-s) or is piped (| tail), its progress
// never reaches the output file in time. So we also watch the file it writes
// and ask the server for the total size.

const ARG = String.raw`("[^"]+"|'[^']+'|[^\s;|&<>]+)`

function unquote(text) {
  return String(text).replace(/^["']|["']$/g, "")
}

function urlName(url) {
  try {
    return decodeURIComponent(basename(new URL(url).pathname))
  } catch {
    return ""
  }
}

// { url, path } for a curl/wget command that saves to a file, else null.
export function shellTarget(part, cwd) {
  const url = part.match(/https?:\/\/[^\s"'<>|;&]+/)?.[0]
  if (!url) return null
  let out = null
  let dir = ""
  if (/\bcurl\b/.test(part)) {
    const o = part.match(new RegExp(`\\s(?:-[a-zA-Z]*o|--output)(?:\\s+|=)${ARG}`))
    if (o) out = unquote(o[1])
    else if (/\s(?:-[a-zA-Z]*O|--remote-name)(?=\s|$)/.test(part)) out = urlName(url)
  } else if (/\bwget\b/.test(part)) {
    const o = part.match(new RegExp(`\\s(?:-[a-zA-Z]*O\\s*|--output-document(?:\\s+|=))${ARG}`))
    out = o ? unquote(o[1]) : urlName(url)
    const p = part.match(new RegExp(`\\s(?:-P|--directory-prefix)(?:\\s+|=)${ARG}`))
    if (p && !o) dir = unquote(p[1])
  } else return null
  if (!out || out === "-" || out.startsWith("$")) return null
  if (dir) out = `${dir}/${out}`
  if (out.startsWith("~/")) out = homedir() + out.slice(1)
  if (!isAbsolute(out)) {
    if (!cwd) return null
    out = resolve(cwd, out)
  }
  return { url, path: out }
}

// Total size of a remote file, or 0 if the server won't say.
async function remoteSize(url) {
  try {
    const head = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(8000) })
    const size = Number(head.headers.get("content-length")) || 0
    if (head.ok && size > 0) return size
  } catch {
    // try a one-byte range request below
  }
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-0" }, redirect: "follow", signal: AbortSignal.timeout(8000) })
    await res.body?.cancel().catch(() => {})
    const range = res.headers.get("content-range")?.match(/\/(\d+)\s*$/)
    return range ? Number(range[1]) : 0
  } catch {
    return 0
  }
}

function watchShell(info) {
  const sessionID = info?.metadata?.sessionID
  if (typeof sessionID !== "string" || !info.id || !info.file) return
  if (state.watched.has(info.id)) return
  const part = downloadPart(info.command)
  if (!part) return
  state.watched.add(info.id)

  // The model's own words for the command win over a guessed label.
  const explained = descriptionFor(info.command)
  const download = {
    id: `sh_${info.id}`,
    // A subagent's download shows in the card of the session the user sees.
    sessionID: rootSession(sessionID),
    step: stepForSession(sessionID),
    label: explained ? oneLine(explained, 60) : shellLabel(part),
    source: "shell",
    percent: null,
    detail: "",
    command: String(info.command ?? "").trim().slice(0, MAX_COMMAND),
    status: "running",
    updated: Date.now(),
  }
  put(download, true)

  const started = Date.now()
  const target = shellTarget(part, info.cwd)
  let total = 0
  if (target) {
    if (!explained) download.label = `Downloading ${basename(target.path)}`
    void remoteSize(target.url).then((size) => (total = size))
  }
  let lastSize = 0
  let lastTime = started
  let speed = 0

  // Progress from the file growing on disk.
  const fromFile = async () => {
    const file = await stat(target.path).catch(() => null)
    if (!file || file.mtimeMs < started - 1000) return null // not written by this command yet
    const now = Date.now()
    if (now > lastTime && file.size >= lastSize) {
      const instant = ((file.size - lastSize) * 1000) / (now - lastTime)
      speed = speed ? speed * 0.7 + instant * 0.3 : instant
    }
    lastSize = file.size
    lastTime = now
    const percent = total ? Math.min(99, (file.size / total) * 100) : null
    const detail = [
      total ? `${formatBytes(file.size)} of ${formatBytes(total)}` : formatBytes(file.size),
      speed >= 1 ? `${formatBytes(speed)}/s` : "",
    ]
      .filter(Boolean)
      .join(" · ")
    return { percent, detail }
  }

  let stopped = false
  const tick = async () => {
    if (stopped) return
    let progress = parseProgress(await readTail(info.file))
    // The command's own output wins; the file on disk fills in when it's silent.
    if ((!progress || progress.percent === null) && target) progress = (await fromFile()) ?? progress
    if (progress && (progress.percent !== download.percent || progress.detail !== download.detail)) {
      download.percent = progress.percent
      download.detail = progress.detail
      put(download)
    }
    if (Date.now() - started > MAX_WATCH_MS) stop(null)
  }
  const timer = setInterval(() => void tick(), SHELL_POLL_MS)
  const stop = (exit) => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    state.watched.delete(info.id)
    finish(download, exit === 0 || exit === null ? "done" : "error", exit && exit !== 0 ? `Exited with code ${exit}` : undefined)
  }
  state.stops ??= new Map()
  state.stops.set(info.id, stop)
}

function shellExited(data) {
  const stop = state.stops?.get(data?.id)
  if (!stop) return
  state.stops.delete(data.id)
  // One last read so the final percentage shows before it closes.
  setTimeout(() => stop(typeof data.exit === "number" ? data.exit : null), SHELL_POLL_MS)
}

// Subscribes this plugin instance to shell events. Returns a cleanup function.
export function startShellWatcher(ctx, emitFn) {
  state.emitters.add(emitFn)
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["shell.created", "shell.exited"], signal: controller.signal })) {
        if (event.type === "shell.created") watchShell(event.data?.info)
        else if (event.type === "shell.exited") shellExited(event.data)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[opencode-trail] shell watcher stopped", error)
    }
  })()
  return () => {
    controller.abort()
    state.emitters.delete(emitFn)
  }
}
