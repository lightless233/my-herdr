import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, checking, closeOverlay, exec, notify, openOverlay, panes, props, run, setShared, shared, spaces, terminals } from "herdr";
import { SAFE_PID, SAFE_SID, appKeyFor, normalizeAppTag, sessionIdFromArgv } from "./details.js";

export const FORK_STORE_KEY = "agent.forks";
export const SAFE_MSG_ID = /^step-[0-9]{1,8}$/;
const MAX_FORK_EDGES = 500;

const AGY_STRIP_VALUE_FLAGS = new Set([
  "-r", "--conversation", "--resume",
  "-i", "--prompt-interactive",
  "-p", "--print", "--prompt",
  "--print-timeout", "--input-format", "--output-format", "--json-schema", "--log-file",
]);

const AGY_STRIP_BOOL_FLAGS = new Set([
  "-c", "--continue", "--new-project", "--disable-slash-commands",
]);

const AGY_KEEP_VALUE_FLAGS = new Set([
  "--model", "--effort", "--mode", "--agent", "--project", "--add-dir", "--settings",
]);

const AGY_KEEP_BOOL_FLAGS = new Set([
  "--dangerously-skip-permissions", "--sandbox", "--no-server", "--server", "--remote-control",
]);

export const AGY_FORK_SCRIPT = String.raw`
agy_bin="$1"
argv_sid="$2"
label_sid="$3"
label_app="$4"
fgpid="$5"
fork_cwd="$6"
fork_msg_id="$7"

resolve_bin() {
  cand="$1"
  if [ -n "$cand" ]; then
    case "$cand" in
      */*) [ -x "$cand" ] && { printf '%s' "$cand"; return 0; } ;;
      *) command -v "$cand" 2>/dev/null && return 0 ;;
    esac
  fi
  command -v agy 2>/dev/null && return 0
  for p in "$HOME/.local/bin/agy" "/usr/local/bin/agy"; do
    [ -x "$p" ] && { printf '%s' "$p"; return 0; }
  done
  return 1
}

agy_exec=$(resolve_bin "$agy_bin" || true)
if [ -z "$agy_exec" ]; then
  printf 'ERR\tNO_BIN\tagy binary not found on PATH or ~/.local/bin/agy\n'
  exit 0
fi

if ! command -v python3 >/dev/null 2>&1; then
  printf 'ERR\tNO_PYTHON\tpython3 is required to run agy acp fork\n'
  exit 0
fi

collect_pids() {
  root="$1"
  [ -n "$root" ] || return 0
  out="$root"
  if [ -d "/proc/$root" ]; then
    kids=$(ps -eo pid=,ppid= 2>/dev/null | awk -v r="$root" '$2 == r { print $1 }')
    for k in $kids; do
      out="$out $k"
      gkids=$(ps -eo pid=,ppid= 2>/dev/null | awk -v r="$k" '$2 == r { print $1 }')
      for g in $gkids; do
        out="$out $g"
      done
    done
  fi
  printf '%s' "$out"
}

extract_uuid() {
  printf '%s' "$1" | sed -n 's/.*\([0-9a-fA-F]\{8\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{12\}\).*/\1/p'
}

has_conv_db() {
  [ -n "$1" ] && [ -f "$HOME/.gemini/antigravity-cli/conversations/$1.db" ]
}

# Resolve live Antigravity conversation ID:
#   1. /proc/<pid>/fd presence/<uuid>.lock (live ground truth, tracks in-session /resume and /fork)
#   2. /proc/<pid>/fd conversations/<uuid>.db
#   3. Disk-verified herdr.session_id label (fresher than launch argv on macOS without /proc)
#   4. Disk-verified launch argv (-r / --conversation / --resume)
lock_sid=""
db_sid=""
pids=$(collect_pids "$fgpid")
if [ -n "$pids" ]; then
  for p in $pids; do
    [ -d "/proc/$p/fd" ] || continue
    for fd in "/proc/$p/fd"/*; do
      [ -L "$fd" ] || continue
      target=$(readlink "$fd" 2>/dev/null || true)
      case "$target" in
        *.gemini/antigravity-cli/presence/*.lock)
          cand=$(extract_uuid "$(basename "$target")")
          [ -n "$cand" ] && lock_sid="$cand"
          ;;
        *.gemini/antigravity-cli/conversations/*.db)
          cand=$(extract_uuid "$(basename "$target")")
          [ -n "$cand" ] && db_sid="$cand"
          ;;
      esac
    done
  done
fi

parent_sid=""
if has_conv_db "$lock_sid"; then
  parent_sid="$lock_sid"
elif has_conv_db "$db_sid"; then
  parent_sid="$db_sid"
elif [ -n "$label_sid" ] && { [ -z "$label_app" ] || [ "$label_app" = "antigravity" ]; } && has_conv_db "$label_sid"; then
  parent_sid="$label_sid"
elif has_conv_db "$argv_sid"; then
  parent_sid="$argv_sid"
fi

if [ -z "$parent_sid" ]; then
  if [ -n "$lock_sid" ] || [ -n "$label_sid" ] || [ -n "$argv_sid" ]; then
    printf 'ERR\tNO_DB\tNo saved conversation DB on disk yet (send at least one message first).\n'
  else
    printf 'ERR\tNO_SESSION\tCould not detect an active Antigravity session ID for this terminal.\n'
  fi
  exit 0
fi

if [ -z "$fork_cwd" ] || [ ! -d "$fork_cwd" ]; then
  fork_cwd="$HOME"
fi

python3 - "$agy_exec" "$parent_sid" "$fork_cwd" "$fork_msg_id" <<'PY'
import json, os, re, select, subprocess, sys, time

agy_exec, parent_sid, fork_cwd, fork_msg_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

def emit_err(code, msg):
    clean = str(msg).replace("\t", " ").replace("\r", " ").replace("\n", " ").strip()
    print(f"ERR\t{code}\t{clean[:300]}")

def latest_completed_step_id(sid):
    path = os.path.expanduser(f"~/.gemini/antigravity-cli/brain/{sid}/.system_generated/logs/transcript.jsonl")
    if not os.path.isfile(path):
        return ""
    last = None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except Exception:
                    continue
                if (
                    row.get("type") == "PLANNER_RESPONSE"
                    and not row.get("tool_calls")
                    and isinstance(row.get("content"), str)
                    and row["content"].strip()
                    and isinstance(row.get("step_index"), int)
                ):
                    last = row["step_index"]
    except Exception:
        return ""
    return f"step-{last}" if last is not None else ""

# Both calls share one ACP stream, including data read past a response.
stdout_buf = bytearray()
stderr_tail = bytearray()

def rpc_call(proc, req_id, method, params, timeout):
    msg = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
    proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
    stdout_fd = proc.stdout.fileno()
    stderr_fd = None if proc.stderr.closed else proc.stderr.fileno()
    deadline = time.monotonic() + timeout
    while True:
        newline = stdout_buf.find(b"\n")
        if newline >= 0:
            line = stdout_buf[:newline]
            del stdout_buf[:newline + 1]
            try:
                data = json.loads(line)
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            if (isinstance(data, dict) and data.get("id") == req_id
                    and "method" not in data and ("result" in data or "error" in data)):
                return data
            continue

        rem = deadline - time.monotonic()
        if rem <= 0:
            detail = stderr_tail.decode("utf-8", errors="replace").strip()[-220:]
            raise TimeoutError(f"ACP {method} timed out after {int(timeout)}s" + (f": {detail}" if detail else ""))
        fds = [stdout_fd] if stderr_fd is None else [stdout_fd, stderr_fd]
        ready, _, _ = select.select(fds, [], [], rem)
        if stderr_fd in ready:
            chunk = os.read(stderr_fd, 4096)
            if chunk:
                stderr_tail.extend(chunk)
                del stderr_tail[:-4096]
            else:
                proc.stderr.close()
                stderr_fd = None
        if stdout_fd in ready:
            chunk = os.read(stdout_fd, 4096)
            if not chunk:
                detail = stderr_tail.decode("utf-8", errors="replace").strip()[-220:]
                raise RuntimeError(f"agy acp exited during {method}: {detail or 'unexpected EOF'}")
            stdout_buf.extend(chunk)

if fork_msg_id and not re.match(r"^step-[0-9]{1,8}$", fork_msg_id):
    emit_err("BAD_MSG_ID", f"Invalid fork messageId: {fork_msg_id}")
    sys.exit(0)

recorded_msg_id = fork_msg_id or latest_completed_step_id(parent_sid)

proc = None
try:
    proc = subprocess.Popen(
        [agy_exec, "acp", "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
        cwd=fork_cwd,
    )
    init_res = rpc_call(proc, 1, "initialize", {
        "protocolVersion": 1,
        "clientCapabilities": {},
        "clientInfo": {"name": "herdr-unified-side", "version": "1.0.0"},
    }, 15.0)
    if "error" in init_res:
        err = init_res["error"] or {}
        emit_err("ACP_INIT", err.get("message") or json.dumps(err))
        sys.exit(0)

    fork_params = {
        "sessionId": parent_sid,
        "cwd": fork_cwd,
        "mcpServers": [],
    }
    if fork_msg_id:
        fork_params["_meta"] = {"jetbrains": {"air": {"fork": {"messageId": fork_msg_id}}}}

    fork_res = rpc_call(proc, 2, "session/fork", fork_params, 20.0)
    if "error" in fork_res:
        err = fork_res["error"] or {}
        emit_err("ACP_FORK", err.get("message") or json.dumps(err))
        sys.exit(0)

    new_sid = (fork_res.get("result") or {}).get("sessionId")
    if not isinstance(new_sid, str) or not new_sid.strip():
        emit_err("NO_RESULT", "ACP session/fork returned no sessionId")
        sys.exit(0)

    print(f"OK\t{parent_sid}\t{new_sid.strip()}\t{recorded_msg_id}")
except Exception as exc:
    emit_err("EXEC", exc)
finally:
    if proc is not None:
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except Exception:
                proc.kill()
PY
`;

export function canForkApp(appKey) {
  return appKey === "antigravity";
}

export function canForkTarget({ agent, pane, term }) {
  return canForkApp(appKeyFor(agent, pane, term));
}

function basename(token) {
  return String(token ?? "").replace(/^.*[\\/]/, "").toLowerCase();
}

function sourceArgv(term) {
  if (Array.isArray(term?.foreground?.argv) && term.foreground.argv.length) return term.foreground.argv;
  if (Array.isArray(term?.argv) && term.argv.length) return term.argv;
  return [];
}

export function agyBinaryFromTerm(term) {
  const argv = sourceArgv(term);
  for (const tok of argv) {
    if (basename(tok) === "agy") return String(tok);
  }
  return "agy";
}

export function extractAgyLaunchSpec(term) {
  const argv = sourceArgv(term).map(x => String(x ?? ""));
  const agyIdx = argv.findIndex(tok => basename(tok) === "agy");
  if (agyIdx < 0) return { prefix: ["agy"], flags: [] };

  const prefix = argv.slice(0, agyIdx + 1);
  const flags = [];
  for (let i = agyIdx + 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--" || !arg.startsWith("-")) break;
    const eqAt = arg.indexOf("=");
    const flag = eqAt >= 0 ? arg.slice(0, eqAt) : arg;
    const hasInline = eqAt >= 0;

    if (AGY_STRIP_VALUE_FLAGS.has(flag)) {
      if (!hasInline) i++;
      continue;
    }
    if (AGY_STRIP_BOOL_FLAGS.has(flag)) continue;

    if (AGY_KEEP_VALUE_FLAGS.has(flag)) {
      if (hasInline) {
        flags.push(arg);
      } else if (i + 1 < argv.length) {
        flags.push(flag, argv[++i]);
      }
      continue;
    }
    if (AGY_KEEP_BOOL_FLAGS.has(flag)) {
      flags.push(arg);
    }
  }
  return { prefix, flags };
}

export function buildAgyForkArgv(term, newSessionId) {
  const { prefix, flags } = extractAgyLaunchSpec(term);
  return [...prefix, ...flags, "--conversation", newSessionId];
}

export function readForkStore() {
  const raw = shared(FORK_STORE_KEY);
  if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.edges && typeof raw.edges === "object") {
    return { version: raw.version ?? 1, edges: raw.edges };
  }
  return { version: 1, edges: {} };
}

export function recordForkEdge(edge) {
  if (!edge?.childId || !edge?.parentId) return;
  const prevEdges = { ...readForkStore().edges };
  prevEdges[edge.childId] = {
    parentId: edge.parentId,
    harness: edge.harness || "antigravity",
    cwd: edge.cwd || "",
    machine: edge.machine ?? null,
    space: edge.space ?? null,
    forkedAt: edge.forkedAt ?? Date.now(),
    sourceTitle: edge.sourceTitle || "",
    forkMessageId: edge.forkMessageId ?? null,
    ...(Array.isArray(edge.launchPrefix) && edge.launchPrefix.length ? { launchPrefix: edge.launchPrefix } : {}),
    ...(Array.isArray(edge.launchFlags) && edge.launchFlags.length ? { launchFlags: edge.launchFlags } : {}),
  };
  const keys = Object.keys(prevEdges);
  if (keys.length > MAX_FORK_EDGES) {
    keys.sort((a, b) => (prevEdges[a]?.forkedAt ?? 0) - (prevEdges[b]?.forkedAt ?? 0));
    for (const old of keys.slice(0, keys.length - MAX_FORK_EDGES)) delete prevEdges[old];
  }
  setShared(FORK_STORE_KEY, { version: 1, edges: prevEdges });
}

export async function runAgyFork({
  agyBin = "agy",
  argvSid = "",
  labelSid = "",
  labelApp = "",
  fgPid = "",
  cwd = "",
  machine = null,
  forkMessageId = "",
}) {
  const safeArgvSid = SAFE_SID.test(argvSid) ? argvSid : "";
  const safeLabelSid = SAFE_SID.test(labelSid) ? labelSid : "";
  const safeFgPid = SAFE_PID.test(fgPid) ? fgPid : "";
  const safeMsgId = forkMessageId && SAFE_MSG_ID.test(forkMessageId) ? forkMessageId : "";
  if (forkMessageId && !safeMsgId) {
    throw new Error(`Invalid fork messageId: ${forkMessageId}`);
  }

  const res = await exec(
    "sh",
    ["-c", AGY_FORK_SCRIPT, "_", agyBin || "agy", safeArgvSid, safeLabelSid, labelApp || "", safeFgPid, cwd || "", safeMsgId],
    { on: machine, cwd: cwd || undefined, timeout: 40000 },
  );
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || `exit ${res.code}`).trim());
  }

  let parentSid = "";
  let childSid = "";
  let recordedMsgId = "";
  let errMsg = "";
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts[0] === "OK" && parts[1] && parts[2]) {
      parentSid = parts[1].trim();
      childSid = parts[2].trim();
      recordedMsgId = (parts[3] ?? "").trim();
      break;
    }
    if (parts[0] === "ERR") {
      errMsg = parts.slice(2).join("\t").trim() || parts[1] || "Fork failed";
      break;
    }
  }
  if (errMsg) throw new Error(errMsg);
  if (!SAFE_SID.test(childSid)) {
    throw new Error("Invalid forked session ID returned by agy acp.");
  }
  return {
    parentSid,
    childSid,
    forkMessageId: SAFE_MSG_ID.test(recordedMsgId) ? recordedMsgId : (safeMsgId || null),
  };
}

export function launchAgyConversation({ sessionId, spaceId = null, cwd = "", launchSpec = null }) {
  const prefix = Array.isArray(launchSpec?.prefix) && launchSpec.prefix.length ? launchSpec.prefix : ["agy"];
  const flags = Array.isArray(launchSpec?.flags) ? launchSpec.flags : [];
  const argv = [...prefix, ...flags, "--conversation", sessionId];
  const allSpaces = spaces();
  const targetSpace = spaceId && allSpaces.some(s => s.id === spaceId)
    ? spaceId
    : (allSpaces.find(s => s.active)?.id ?? null);
  const activeSpace = allSpaces.find(s => s.active);
  if (targetSpace && activeSpace?.id !== targetSpace) {
    run("space.select", { id: targetSpace });
  }
  run("tab.new", {
    ...(targetSpace ? { space: targetSpace } : {}),
    ...(cwd ? { folder: cwd } : {}),
    argv,
  });
}

export function openForkRunner(target) {
  openOverlay({
    mod: "unified-side",
    kind: "window",
    width: 264,
    height: 44,
    props: { fork: target },
  });
}

export class ForkRunner {
  constructor(target, cx) {
    this.target = target ?? {};
    this.cancelled = false;
    this.statusText = "Forking conversation…";
    if (!checking()) this.start(cx);
  }

  closeSelf() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  cancel() {
    this.cancelled = true;
    this.closeSelf();
  }

  fail(message) {
    if (this.cancelled) return;
    this.closeSelf();
    notify({
      title: "Fork failed",
      body: String(message || "Unknown error").slice(0, 240),
      level: "error",
      timeout: 6000,
    });
  }

  snapshot() {
    const allTerms = terminals();
    const allAgents = agents();
    const allPanes = panes();
    const allSpaces = spaces();

    let pane = this.target.pane ? allPanes.find(p => p.pane === this.target.pane) : null;
    let termAddr = this.target.terminal || pane?.terminal || null;
    let agent = termAddr
      ? allAgents.find(a => a.address === termAddr)
      : (this.target.pane ? allAgents.find(a => a.pane === this.target.pane) : null);
    if (!termAddr && agent) termAddr = agent.address;
    if (!pane && agent?.pane) pane = allPanes.find(p => p.pane === agent.pane) ?? null;

    const term = termAddr ? allTerms.find(t => t.address === termAddr) ?? null : null;
    const spaceId = this.target.space
      || agent?.space
      || allSpaces.find(s => s.tabs.some(tb => tb.id === (this.target.tab || pane?.tab)))?.id
      || null;
    const space = spaceId ? allSpaces.find(s => s.id === spaceId) ?? null : null;

    return { termAddr, term, agent, pane, space };
  }

  start(cx) {
    const { termAddr, term, agent, pane, space } = this.snapshot();
    const appKey = appKeyFor(agent, pane, term);
    if (!canForkApp(appKey)) {
      cx.timer.after(0, () => this.fail("Fork is currently supported for Antigravity (agy) only."));
      return;
    }

    const argvSid = sessionIdFromArgv(term?.foreground?.argv) || sessionIdFromArgv(term?.argv);
    const labelSid = term?.labels?.["herdr.session_id"]?.trim() || "";
    const labelApp = normalizeAppTag(term?.labels?.["herdr.session_app"]);
    const fgPid = term?.foreground?.pid ? String(term.foreground.pid) : "";
    const cwd = term?.foreground?.cwd || pane?.cwd || space?.folder || term?.cwd || "";
    const machine = space?.machine ?? (termAddr?.includes("/") ? termAddr.split("/")[0] : null);
    const agyBin = agyBinaryFromTerm(term);
    const launchSpec = extractAgyLaunchSpec(term);
    const sourceTitle = term?.labels?.["herdr.session_title"]?.trim()
      || term?.report?.title?.trim()
      || pane?.name?.trim()
      || agent?.pane_name?.trim()
      || "";

    cx.spawn(async () => {
      try {
        const result = await runAgyFork({
          agyBin,
          argvSid,
          labelSid,
          labelApp,
          fgPid,
          cwd,
          machine,
        });
        if (this.cancelled) return;

        recordForkEdge({
          parentId: result.parentSid,
          childId: result.childSid,
          harness: "antigravity",
          cwd,
          machine,
          space: space?.id ?? null,
          sourceTitle,
          forkMessageId: result.forkMessageId,
          launchPrefix: launchSpec.prefix,
          launchFlags: launchSpec.flags,
        });

        launchAgyConversation({
          sessionId: result.childSid,
          spaceId: space?.id ?? null,
          cwd,
          launchSpec,
        });
        this.closeSelf();
      } catch (e) {
        this.fail(e?.message ?? e);
      }
    });
  }

  render(t) {
    return h_flex().id("agent-fork-runner").size_full().px(14).gap(10).items_center()
      .bg(t.popover).text_size(12.5).text_color(t.foreground)
      .child(svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.working).spin(900))
      .child(div().flex_1().min_w(0).truncate().child(this.statusText))
      .child(h_flex().id("fork-runner-close").size(22).flex_none().items_center().justify_center().rounded(6)
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .tooltip("Cancel")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => this.cancel())
        .child(svg("mods/workspace-chrome/x.svg").size(12).flex_none()));
  }
}
