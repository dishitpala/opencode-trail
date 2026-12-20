// opencode-trail: shell commands in plain English.
//
//   describeCommand("cd x && git clone --depth 1 https://github.com/python/cpython")
//     -> "Cloning python/cpython"
//
// Used for download rows and for what a subagent is doing. Unknown commands
// fall back to "Running <program>".

import { basename } from "node:path"

const SKIP = /^(cd|pushd|popd|export|set|source|\.|true|false|:|echo|printf|mkdir|sleep|test|\[)$/

function words(part) {
  const out = []
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(part))) {
    let word = m[1] ?? m[2]
    if (word === undefined) {
      // Unquoted: drop shell punctuation stuck to it, as in "(curl" or "file.gguf)".
      word = m[3].replace(/^[({]+/, "")
      if (!word.includes("(")) word = word.replace(/[)};]+$/, "")
      if (!word) continue
    }
    out.push(word)
  }
  // Drop leading env assignments (FOO=1 cmd) and wrappers that only change
  // how the real command runs: "timeout 40 rsync …" is an rsync.
  for (;;) {
    if (!out.length) break
    const first = basename(out[0])
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0]) || /^(sudo|doas|time|nohup|exec|env|command|builtin|npx|bunx|uvx|pnpx|caffeinate|unbuffer|stdbuf|ionice|chronic|xargs)$/.test(first)) {
      out.shift()
      // Their own options: "sudo -u x", "env -i", "stdbuf -oL", "xargs -n 1"
      while (out.length && out[0].startsWith("-")) out.shift()
      continue
    }
    if (/^(timeout|gtimeout)$/.test(first)) {
      out.shift()
      while (out.length && out[0].startsWith("-")) out.splice(0, /^-(s|k)$|^--(signal|kill-after)$/.test(out[0]) ? 2 : 1)
      if (out.length && /^\d+(\.\d+)?[smhd]?$/.test(out[0])) out.shift() // the duration
      continue
    }
    if (first === "nice") {
      out.shift()
      while (out.length && out[0].startsWith("-")) out.splice(0, /^-n$/.test(out[0]) ? 2 : 1)
      continue
    }
    break
  }
  return out
}

function program(word) {
  // Stray shell punctuation never names a program: "(curl", "{make", "`ls"
  return basename(String(word ?? "").replace(/^[({`$]+/, "").replace(/[)};&`]+$/, ""))
}

// Index of the bracket that closes the one at `open`, skipping quotes.
function closing(src, open, openCh, closeCh) {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === "\\") { i++; continue }
    if (c === "'") { const end = src.indexOf("'", i + 1); if (end < 0) return -1; i = end; continue }
    if (c === '"') { i = skipDouble(src, i); if (i < 0) return -1; continue }
    if (c === openCh) depth++
    else if (c === closeCh && --depth === 0) return i
  }
  return -1
}

function skipDouble(src, i) {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === "\\") { j++; continue }
    if (src[j] === '"') return j
  }
  return -1
}

// Splits a command line the way the shell does: at ;, &, &&, ||, |, and
// newlines, but never inside quotes, $(…), subshells or heredoc bodies.
// Commands inside $(…), (…), bash -c "…" and eval "…" come out as parts too.
function splitShell(src, depth = 0) {
  const result = []
  let cur = ""
  let heredocs = []
  const flush = () => {
    const text = cur.trim()
    cur = ""
    if (!text) return
    for (const inner of nestedScript(text, depth)) result.push(inner)
    result.push(text)
  }
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const atStart = cur.trim() === ""
    if (c === "\\") { cur += c + (src[i + 1] ?? ""); i++; continue }
    if (c === "'") { const end = src.indexOf("'", i + 1); const stop = end < 0 ? src.length - 1 : end; cur += src.slice(i, stop + 1); i = stop; continue }
    if (c === '"') { const end = skipDouble(src, i); const stop = end < 0 ? src.length - 1 : end; cur += src.slice(i, stop + 1); i = stop; continue }
    if (c === "`") { const end = src.indexOf("`", i + 1); const stop = end < 0 ? src.length - 1 : end; if (depth < 3) result.push(...splitShell(src.slice(i + 1, stop), depth + 1)); cur += "_"; i = stop; continue }
    if (c === "$" && src[i + 1] === "(") {
      const end = closing(src, i + 1, "(", ")")
      const stop = end < 0 ? src.length - 1 : end
      if (depth < 3) result.push(...splitShell(src.slice(i + 2, stop), depth + 1))
      cur += "_"
      i = stop
      continue
    }
    if (c === "(" && atStart) {
      // A subshell: its commands are parts of their own.
      const end = closing(src, i, "(", ")")
      const stop = end < 0 ? src.length - 1 : end
      if (depth < 3) result.push(...splitShell(src.slice(i + 1, stop), depth + 1))
      i = stop
      continue
    }
    if ((c === "{" || c === "}") && atStart && /\s|;|$/.test(src[i + 1] ?? "")) continue // command group braces
    if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
      // Heredoc: remember its terminator; its body is data, not commands.
      const m = src.slice(i + 2).match(/^-?\s*(?:'([^']+)'|"([^"]+)"|(\w+))/)
      if (m) {
        heredocs.push(m[1] ?? m[2] ?? m[3])
        i += 1 + m[0].length
        continue
      }
    }
    if (c === "\n") {
      flush()
      for (const term of heredocs) {
        const next = src.indexOf("\n", i + 1)
        let lineStart = i + 1
        while (lineStart < src.length) {
          const lineEnd = src.indexOf("\n", lineStart)
          const line = src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd)
          if (line.trim() === term) { i = lineEnd < 0 ? src.length : lineEnd; break }
          if (lineEnd < 0) { i = src.length; break }
          lineStart = lineEnd + 1
        }
        void next
      }
      heredocs = []
      continue
    }
    if ((c === "&" && src[i + 1] === "&") || (c === "|" && src[i + 1] === "|")) { flush(); i++; continue }
    if (c === "&" && (src[i - 1] === ">" || src[i + 1] === ">" || src[i - 1] === "<")) { cur += c; continue } // 2>&1, &>
    if (c === ";" || c === "&" || c === "|") { flush(); continue }
    cur += c
  }
  flush()
  return result
}

// bash -c "…", sh -c '…', eval "…": the commands inside.
function nestedScript(part, depth) {
  if (depth >= 3) return []
  const w = words(part)
  const cmd = program(w[0])
  if (/^(bash|sh|zsh|dash|ksh)$/.test(cmd)) {
    const flag = w.findIndex((a) => /^-[a-z]*c$/.test(a))
    if (flag >= 0 && w[flag + 1]) return splitShell(w[flag + 1], depth + 1)
  }
  if (cmd === "eval" && w[1]) return splitShell(w.slice(1).join(" "), depth + 1)
  return []
}

// The commands in a command line, in the order they run, with redirections
// removed. Wrapper shells (bash -c) and placeholders drop out.
function parts(command) {
  return splitShell(String(command))
    .map((part) => part.replace(/\s\d?>&\d/g, "").replace(/\s(?:\d|&)?>>?\s*\S+/g, "").replace(/\s<<?\s*\S+/g, "").trim())
    // Shell keywords in front of a command: "do curl …", "if git pull; then", "time make"
    .map((part) => part.replace(/^(?:(?:if|then|else|elif|do|while|until|time|!)\s+)+/, "").trim())
    .filter((part) => {
      const w = words(part)
      if (!w.length) return false
      const cmd = program(w[0])
      if (!cmd || cmd === "_") return false
      // Loop and case headers, and the words that close blocks.
      if (/^(for|select|case|done|fi|esac|then|else|do|function)$/.test(cmd)) return false
      // The wrapper itself: its inner commands are already listed.
      if (/^(bash|sh|zsh|dash|ksh)$/.test(cmd) && w.some((a) => /^-[a-z]*c$/.test(a))) return false
      if (cmd === "eval") return false
      return true
    })
}

function firstArg(args, skipValueFlags = []) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (skipValueFlags.includes(a)) {
      i++
      continue
    }
    if (!a.startsWith("-")) return a
  }
  return ""
}

function repoName(url) {
  const clean = String(url).replace(/\.git$/, "").replace(/\/+$/, "")
  const m = clean.match(/[:/]([^/:]+\/[^/:]+)$/)
  return m ? m[1] : basename(clean)
}

function urlFile(url) {
  try {
    const name = decodeURIComponent(basename(new URL(url).pathname))
    return name && name !== "/" ? name : new URL(url).host
  } catch {
    return basename(String(url))
  }
}

function shortList(items, max = 3) {
  const list = items.filter(Boolean)
  if (!list.length) return ""
  return list.length > max ? `${list.slice(0, max).join(", ")} and ${list.length - max} more` : list.join(", ")
}

function packages(args) {
  return shortList(args.filter((a) => !a.startsWith("-") && !/^(install|add|i|ci|upgrade|fetch|get)$/.test(a)))
}

function describePart(part) {
  const w = words(part)
  if (!w.length) return ""
  const cmd = program(w[0])
  const sub = w[1] ?? ""
  const rest = w.slice(1)

  switch (cmd) {
    case "git": {
      const args = w.slice(2)
      switch (sub) {
        case "clone": {
          const url = args.find((a) => /^(https?:|git@|ssh:)/.test(a)) ?? firstArg(args, ["--depth", "-b", "--branch"])
          return url ? `Cloning ${repoName(url)}` : "Cloning a repository"
        }
        case "pull": return "Pulling the latest changes"
        case "fetch": return "Fetching from the remote"
        case "push": return "Pushing commits"
        case "status": return "Checking git status"
        case "diff": return "Looking at the changes"
        case "log": return "Reading the commit history"
        case "commit": return "Committing changes"
        case "checkout": case "switch": return `Switching to ${firstArg(args, ["-b"]) || "another branch"}`
        case "add": return "Staging changes"
        case "lfs": return "Fetching large files"
        default: return sub ? `Running git ${sub}` : "Running git"
      }
    }
    case "curl":
    case "wget":
    case "aria2c": {
      const url = w.find((a) => /^https?:\/\//.test(a))
      // curl -o FILE / -sLo FILE; wget -O FILE / -qO FILE / -qO- (attached value)
      const flagRe = cmd === "curl" ? /^(-[a-zA-Z]*o|--output)$/ : /^(-[a-zA-Z]*O|--output-document)$/
      const flag = w.findIndex((a) => flagRe.test(a))
      const attached = cmd === "curl" ? undefined : w.map((a) => a.match(/^-[a-zA-Z]*O(.+)$|^--output-document=(.+)$/)).find(Boolean)
      const out = flag >= 0 ? w[flag + 1] : attached ? (attached[1] ?? attached[2]) : undefined
      if (out === "-") return url ? `Fetching ${new URL(url).host}` : "Fetching a URL"
      const remoteName = cmd !== "curl" || w.some((a) => /^-[a-zA-Z]*O$|^--remote-name$/.test(a))
      const name = out && out !== "-" && !/^https?:/.test(out) ? basename(out) : url ? urlFile(url) : ""
      if (!out && !remoteName) {
        return url ? `Fetching ${new URL(url).host}` : "Fetching a URL"
      }
      // A name built from a variable ("$f.zip") says nothing: describe it generally.
      if (!name || name.includes("$")) return "Downloading files"
      return `Downloading ${name}`
    }
    case "docker":
    case "podman": {
      const s = sub === "image" ? w[2] : sub
      const target = firstArg(w.slice(sub === "image" ? 3 : 2), ["-t", "--tag", "-f", "--file", "--name", "-p", "-v", "-e"])
      if (s === "pull") return `Pulling image ${target}`.trim()
      if (s === "build") return "Building an image"
      if (s === "run") return `Running container ${target}`.trim()
      if (s === "compose") return `Running docker compose ${w[2] ?? ""}`.trim()
      return `Running ${cmd} ${s}`.trim()
    }
    case "pip":
    case "pip3":
    case "pipx":
      if (sub === "install") return `Installing ${packages(w.slice(2)) || "Python packages"}`
      return `Running pip ${sub}`.trim()
    case "uv":
      if (sub === "pip" && w[2] === "install") return `Installing ${packages(w.slice(3)) || "Python packages"}`
      if (sub === "sync") return "Installing Python dependencies"
      if (sub === "add") return `Adding ${packages(w.slice(2))}`
      if (sub === "run") return describePart(w.slice(2).join(" ")) || "Running a script"
      return `Running uv ${sub}`.trim()
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      if (/^(install|i|ci|add)$/.test(sub) || (cmd === "yarn" && !sub)) {
        const pk = packages(w.slice(2))
        return pk ? `Installing ${pk}` : "Installing dependencies"
      }
      if (sub === "test" || (sub === "run" && /test/.test(w[2] ?? ""))) return "Running the tests"
      if (sub === "run" && /build/.test(w[2] ?? "")) return "Building the project"
      if (sub === "run" && /lint/.test(w[2] ?? "")) return "Running the linter"
      if (sub === "run" && /dev|start|serve/.test(w[2] ?? "")) return "Starting the dev server"
      if (sub === "run") return `Running the ${w[2] ?? ""} script`.replace(/\s+script$/, " script")
      if (sub === "build") return cmd === "bun" ? "Bundling code" : "Building the project"
      if (cmd === "bun" && sub && !sub.startsWith("-")) return `Running ${basename(sub)}`
      return `Running ${cmd} ${sub}`.trim()
    }
    case "brew":
      if (/^(install|upgrade|reinstall)$/.test(sub)) return `Installing ${packages(w.slice(2)) || "packages"}`
      return `Running brew ${sub}`.trim()
    case "apt":
    case "apt-get":
    case "dnf":
    case "yum":
      if (/^(install|upgrade)$/.test(sub)) return `Installing ${packages(w.slice(2)) || "system packages"}`
      if (sub === "update") return "Updating package lists"
      return `Running ${cmd} ${sub}`.trim()
    case "ollama":
      if (sub === "pull") return `Downloading model ${w[2] ?? ""}`.trim()
      if (sub === "run") return `Running model ${w[2] ?? ""}`.trim()
      return `Running ollama ${sub}`.trim()
    case "huggingface-cli":
    case "hf":
      if (sub === "download") return `Downloading ${w[2] ?? "from Hugging Face"}`
      return `Running ${cmd} ${sub}`.trim()
    case "cargo":
      if (sub === "build") return "Building the Rust project"
      if (sub === "test") return "Running the Rust tests"
      if (sub === "run") return "Running the Rust program"
      if (sub === "install") return `Installing ${packages(w.slice(2)) || "a crate"}`
      if (sub === "fetch") return "Fetching Rust dependencies"
      return `Running cargo ${sub}`.trim()
    case "go":
      if (sub === "build") return "Building the Go project"
      if (sub === "test") return "Running the Go tests"
      if (sub === "run") return "Running the Go program"
      if (sub === "mod") return "Downloading Go modules"
      if (sub === "get" || sub === "install") return `Installing ${packages(w.slice(2)) || "Go packages"}`
      return `Running go ${sub}`.trim()
    case "make":
      return sub && !sub.startsWith("-") ? `Running make ${sub}` : "Building with make"
    case "pytest":
      return "Running the tests"
    case "python":
    case "python3":
    case "node":
    case "deno":
    case "ruby":
    case "perl": {
      if (sub === "-m" && w[2]) return w[2] === "pytest" ? "Running the tests" : w[2] === "pip" ? describePart(`pip ${w.slice(3).join(" ")}`) : `Running ${w[2]}`
      if (sub === "-c" || sub === "-e" || sub === "--input-type=module" || sub === "-") return `Running a ${cmd === "node" ? "Node" : cmd.replace(/3$/, "").replace(/^./, (ch) => ch.toUpperCase())} script`
      if (sub === "--check" && w[2]) return `Checking ${basename(w[2])}`
      const script = firstArg(rest)
      return script ? `Running ${basename(script)}` : `Starting ${cmd}`
    }
    case "ls":
    case "tree":
      return `Listing ${basename(firstArg(rest)) || "files"}`
    case "cat":
    case "head":
    case "tail":
    case "less":
    case "bat":
      return `Reading ${basename(firstArg(rest, ["-n", "-c"])) || "a file"}`
    case "grep":
    case "rg":
    case "ag": {
      const pattern = firstArg(rest, ["-e", "-m", "-A", "-B", "-C", "--max-count", "-g", "--glob", "-t", "--type"])
      return pattern ? `Searching for ${pattern.length > 30 ? pattern.slice(0, 29) + "…" : pattern}` : "Searching files"
    }
    case "find":
    case "fd":
      return "Finding files"
    case "sed":
    case "awk":
      return "Processing text"
    case "rm":
      return `Deleting ${basename(firstArg(rest)) || "files"}`
    case "cp":
      return "Copying files"
    case "mv":
      return "Moving files"
    case "rsync":
    case "scp": {
      const remote = rest.find((a) => /^[\w.-]+:/.test(a) && !/^https?:/.test(a))
      return remote ? `Copying files to ${remote.split(":")[0]}` : "Copying files"
    }
    case "ssh":
      return `Running on ${firstArg(rest, ["-p", "-i", "-o", "-l"]) || "a remote machine"}`
    case "tar":
      return /x/.test(sub) ? "Unpacking an archive" : "Packing an archive"
    case "unzip":
      return `Unpacking ${basename(firstArg(rest)) || "an archive"}`
    case "zip":
      return "Packing an archive"
    case "sleep":
      return "Waiting"
    case "true":
    case "false":
    case ":":
      return ""
    case "tee":
      return `Writing ${basename(firstArg(rest)) || "output"}`
    case "chmod":
    case "chown":
      return "Changing file permissions"
    case "kill":
    case "pkill":
      return "Stopping a process"
    case "ps":
      return "Checking running processes"
    case "opencode":
      return sub === "api" ? "Calling the OpenCode server" : `Running opencode ${sub}`.trim()
    case "gh":
      return sub ? `Using GitHub (${sub}${w[2] && !w[2].startsWith("-") ? " " + w[2] : ""})` : "Using GitHub"
    case "tsc":
      return "Type-checking the code"
    case "eslint":
    case "biome":
    case "ruff":
      return "Running the linter"
    case "prettier":
      return "Formatting the code"
    case "jest":
    case "vitest":
    case "mocha":
      return "Running the tests"
    default:
      return cmd.endsWith(".sh") ? `Running ${cmd}` : `Running ${cmd}`
  }
}

// Each part of a command line with the program it runs: [{ program, text }].
// args: the program's own words, after wrappers like sudo or timeout.
export function commandParts(command) {
  return parts(command).map((text) => {
    const w = words(text)
    return { program: program(w[0] ?? ""), args: w.slice(1), text }
  })
}

// The whole command line in plain English: the first meaningful part.
export function describeCommand(command) {
  const list = parts(command)
  const meaningful = list.filter((part) => !SKIP.test(program(words(part)[0] ?? "")))
  for (const part of meaningful.length ? meaningful : list) {
    try {
      const text = describePart(part)
      if (text) return text
    } catch {
      // try the next part
    }
  }
  return "Running a command"
}

// One specific part (a download command found inside a longer line).
// Goes through the same clean-up (subshells, pipes, redirections) as a full line.
export function describeCommandPart(part) {
  return describeCommand(part)
}
