import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, exec, panes, props, settings, shared, spaces, terminals } from "herdr";
import { icon } from "./menus.js";

export const SAFE_SID = /^[A-Za-z0-9._-]{4,128}$/;
export const SAFE_PID = /^[0-9]{1,10}$/;

const PROBE_SCRIPT = String.raw`
app="$1"
argv_sid="$2"
label_sid="$3"
label_app="$4"
label_file="$5"
fgpid="$6"
created_sec="$7"
seen=""
emitted_files=0

printf 'HOME\t%s\n' "$HOME"

stat_meta() {
  p="$1"
  if [ -d "$p" ]; then
    isdir=1
    sz=0
  else
    isdir=0
    sz=$(stat -c '%s' "$p" 2>/dev/null || stat -f '%z' "$p" 2>/dev/null || echo 0)
  fi
  mt=$(stat -c '%Y' "$p" 2>/dev/null || stat -f '%m' "$p" 2>/dev/null || echo 0)
  printf '%s\t%s\t%s\n' "$sz" "$mt" "$isdir"
}

emit_file() {
  kind="$1"
  p="$2"
  [ -e "$p" ] || return 0
  case "$seen" in
    *"|$p|"*) return 0 ;;
  esac
  seen="$seen|$p|"
  emitted_files=$((emitted_files + 1))
  meta=$(stat_meta "$p")
  printf 'FILE\t%s\t%s\t%s\n' "$kind" "$p" "$meta"
}

sql_first() {
  db="$1"
  sql="$2"
  [ -r "$db" ] || return 0
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 -init /dev/null -readonly -batch -noheader -separator "$(printf '\t')" "$db" "$sql" 2>/dev/null | head -n 1
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import sqlite3, sys
try:
    conn = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=1.0)
    row = conn.execute(sys.argv[2]).fetchone()
    if row:
        print("\t".join("" if v is None else str(v).replace("\t", " ").replace("\n", " ") for v in row))
except Exception:
    pass
' "$db" "$sql" 2>/dev/null
  fi
}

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

probe_app_files() {
  cur_app="$1"
  cur_sid="$2"
  [ -n "$cur_sid" ] || return 0
  case "$cur_app" in
    antigravity|agy|"")
      emit_file "Conversation DB" "$HOME/.gemini/antigravity-cli/conversations/$cur_sid.db"
      emit_file "Transcript" "$HOME/.gemini/antigravity-cli/brain/$cur_sid/.system_generated/logs/transcript.jsonl"
      emit_file "Transcript (Full)" "$HOME/.gemini/antigravity-cli/brain/$cur_sid/.system_generated/logs/transcript_full.jsonl"
      emit_file "Brain Directory" "$HOME/.gemini/antigravity-cli/brain/$cur_sid"
      ;;
  esac
  case "$cur_app" in
    claude|claude-code|"")
      for f in "$HOME/.claude/projects"/*/"$cur_sid.jsonl"; do
        emit_file "Session JSONL" "$f"
      done
      ;;
  esac
  case "$cur_app" in
    codex|"")
      row=$(sql_first "$HOME/.codex/state_5.sqlite" "SELECT rollout_path, COALESCE(NULLIF(trim(name), ''), CASE WHEN title LIKE '<hc %' THEN '' ELSE substr(replace(replace(title, char(10), ' '), char(13), ' '), 1, 120) END) FROM threads WHERE id='$cur_sid' LIMIT 1;")
      if [ -n "$row" ]; then
        rpath=$(printf '%s' "$row" | cut -f1)
        rtitle=$(printf '%s' "$row" | cut -f2-)
        [ -n "$rpath" ] && emit_file "Session Rollout" "$rpath"
        [ -n "$rtitle" ] && printf 'TITLE\t%s\n' "$rtitle"
      fi
      for f in "$HOME/.codex/sessions"/*/*/*/*"$cur_sid.jsonl" "$HOME/.codex/sessions"/*/*/*/*"$cur_sid.jsonl.zst" "$HOME/.codex/archived_sessions"/*"$cur_sid.jsonl" "$HOME/.codex/archived_sessions"/*"$cur_sid.jsonl.zst"; do
        emit_file "Session Rollout" "$f"
      done
      ;;
  esac
  case "$cur_app" in
    pi|"")
      for f in "$HOME/.pi/agent/sessions"/*/*_"$cur_sid.jsonl" "$HOME/.pi/agent/sessions"/*/*"$cur_sid.jsonl"; do
        emit_file "Session JSONL" "$f"
      done
      ;;
  esac
  case "$cur_app" in
    omp|oh-my-pi|"")
      for f in "$HOME/.omp/agent/sessions"/*/*_"$cur_sid.jsonl" "$HOME/.omp/agent/sessions"/*/*"$cur_sid.jsonl"; do
        emit_file "Session JSONL" "$f"
      done
      for d in "$HOME/.omp/agent/sessions"/*/*_"$cur_sid"; do
        [ -d "$d" ] && emit_file "Session Directory" "$d"
      done
      ;;
  esac
}

proc_sid=""
proc_src=""
fd_paths=""
pids=$(collect_pids "$fgpid")

# 1. Process-level direct evidence (immune to stale terminal labels from previous agents)
if [ -n "$pids" ]; then
  # 1a. omp: inspect PID-exclusive log file (~/.omp/logs/omp.<date>.<pid>.log)
  if [ "$app" = "omp" ] || [ -z "$app" ]; then
    omp_log=""
    for p in $pids; do
      if [ -d "/proc/$p/fd" ]; then
        for fd in "/proc/$p/fd"/*; do
          [ -L "$fd" ] || continue
          t=$(readlink "$fd" 2>/dev/null || true)
          case "$t" in
            */.omp/logs/omp.*."$p".log) omp_log="$t"; break ;;
          esac
        done
      fi
      if [ -z "$omp_log" ]; then
        for cand in "$HOME/.omp/logs"/omp.*."$p".log; do
          [ -r "$cand" ] && omp_log="$cand"
        done
      fi
      [ -n "$omp_log" ] && break
    done
    if [ -n "$omp_log" ] && [ -r "$omp_log" ]; then
      cand=$(grep -o '"sessionId":"[A-Za-z0-9._-]*"' "$omp_log" 2>/dev/null | tail -n 1 | sed 's/^"sessionId":"//; s/"$//')
      if [ -n "$cand" ]; then
        proc_sid="$cand"
        proc_src="omp log"
      fi
    fi
  fi

  # 1b. codex (--no-daemon): match process_uuid = pid:<PID>:* in logs_2.sqlite
  if [ -z "$proc_sid" ] && [ "$app" = "codex" ] && [ -r "$HOME/.codex/logs_2.sqlite" ]; then
    for p in $pids; do
      min_ts=0
      if [ -d "/proc/$p" ]; then
        pts=$(stat -c '%Y' "/proc/$p" 2>/dev/null || echo 0)
        [ "$pts" -gt 10 ] 2>/dev/null && min_ts=$((pts - 5))
      elif [ -n "$created_sec" ] && [ "$created_sec" -gt 10 ] 2>/dev/null; then
        min_ts=$((created_sec - 5))
      fi
      tid=$(sql_first "$HOME/.codex/logs_2.sqlite" "SELECT thread_id FROM logs WHERE process_uuid LIKE 'pid:$p:%' AND thread_id IS NOT NULL AND thread_id != '' AND ts >= $min_ts ORDER BY id DESC LIMIT 1;")
      if [ -n "$tid" ]; then
        proc_sid="$tid"
        proc_src="codex db"
        break
      fi
    done
  fi

  # 1c. /proc/<pid>/fd scan for directly open session files (agy DB, jsonl, opencode DB)
  for p in $pids; do
    [ -d "/proc/$p/fd" ] || continue
    for fd in "/proc/$p/fd"/*; do
      [ -L "$fd" ] || continue
      target=$(readlink "$fd" 2>/dev/null || true)
      case "$target" in
        *.gemini/antigravity-cli/presence/*.lock|*.gemini/antigravity-cli/conversations/*.db|*.gemini/antigravity-cli/brain/*|*.claude/projects/*.jsonl|*.codex/sessions/*.jsonl|*.codex/sessions/*.jsonl.zst|*.pi/agent/sessions/*.jsonl|*.omp/agent/sessions/*.jsonl|*/opencode/opencode.db)
          fd_paths="$fd_paths
$target"
          if [ -z "$proc_sid" ]; then
            base=$(basename "$target")
            cand=$(printf '%s' "$base" | sed -n 's/.*\([0-9a-fA-F]\{8\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{4\}-[0-9a-fA-F]\{12\}\).*/\1/p')
            if [ -n "$cand" ]; then
              proc_sid="$cand"
              proc_src="proc fd"
            fi
          fi
          ;;
      esac
    done
  done
fi

# 2. Choose authoritative SID: argv > process evidence > verified label
sid=""
sid_src=""
if [ -n "$argv_sid" ]; then
  sid="$argv_sid"
  sid_src="argv"
elif [ -n "$proc_sid" ]; then
  sid="$proc_sid"
  sid_src="$proc_src"
fi

if [ -n "$sid" ]; then
  printf 'SID\t%s\t%s\n' "$sid" "$sid_src"
  probe_app_files "$app" "$sid"
elif [ -n "$label_sid" ]; then
  # Only accept herdr.session_id label if herdr.session_app agrees (or matches current app's disk files)
  if [ -z "$label_app" ] || [ -z "$app" ] || [ "$label_app" = "$app" ]; then
    if [ -n "$label_file" ] && [ -e "$label_file" ] && [ "$label_app" = "$app" ]; then
      emit_file "Session File" "$label_file"
    fi
    probe_app_files "$app" "$label_sid"
    if [ "$emitted_files" -gt 0 ] || [ -n "$label_app" -a "$label_app" = "$app" ]; then
      printf 'SID\t%s\tlabel\n' "$label_sid"
    fi
  fi
fi

if [ "$app" = "opencode" ]; then
  emit_file "OpenCode DB" "$HOME/.local/share/opencode/opencode.db"
fi

if [ -n "$fd_paths" ]; then
  printf '%s\n' "$fd_paths" | while IFS= read -r target; do
    [ -n "$target" ] || continue
    emit_file "Open FD" "$target"
  done
fi
`;

export function sessionIdFromArgv(argv) {
  if (!Array.isArray(argv)) return "";
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? "");
    const eq = arg.match(/^(?:--(?:conversation|session-id|session|resume)|-r)=(.+)$/);
    if (eq && SAFE_SID.test(eq[1].trim())) return eq[1].trim();
    if (/^(?:--(?:conversation|session-id|session|resume)|-r)$/.test(arg)) {
      const next = String(argv[i + 1] ?? "").trim();
      if (next && !next.startsWith("-") && SAFE_SID.test(next)) return next;
    }
  }
  return "";
}

export function appKeyFor(agent, pane, term) {
  const raw = (agent?.program?.key || pane?.program?.key || term?.program?.key || agent?.app || term?.report?.app || term?.foreground?.name || "").toLowerCase();
  if (raw.includes("antigravity") || raw === "agy") return "antigravity";
  if (raw.includes("claude")) return "claude";
  if (raw.includes("codex")) return "codex";
  if (raw === "omp" || raw.includes("oh-my-pi")) return "omp";
  if (raw === "pi") return "pi";
  if (raw.includes("opencode")) return "opencode";
  return "";
}

export function normalizeAppTag(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s.includes("antigravity") || s === "agy") return "antigravity";
  if (s.includes("claude")) return "claude";
  if (s.includes("codex")) return "codex";
  if (s === "omp" || s.includes("oh-my-pi")) return "omp";
  if (s === "pi") return "pi";
  if (s.includes("opencode")) return "opencode";
  return s;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  const now = new Date();
  const pad = v => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return hm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

function formatFullTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  const pad = v => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function tildePath(path, targetHome) {
  if (!path) return "";
  if (targetHome && (path === targetHome || path.startsWith(targetHome + "/"))) {
    return "~" + path.slice(targetHome.length);
  }
  return path.replace(/^\/home\/[^/]+(?=\/|$)/, "~").replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
}

function cachedTitleFor(addr, sid) {
  const raw = shared("agent.sessionTitles");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const entry = raw[addr];
  if (!entry) return "";
  if (typeof entry === "string") return sid ? "" : entry;
  if (sid && entry.sid && entry.sid !== sid) return "";
  return entry.title || "";
}

function statusPill(t, status) {
  if (!status) return null;
  const labels = { working: "Working", blocked: "Needs you", done: "Done", idle: "Idle" };
  const label = labels[status] ?? status;
  if (status === "blocked") {
    return h_flex().h(22).px(8).gap(5).flex_none().items_center().rounded_full()
      .bg(t.blocked + "22").text_size(11.5).font_semibold().text_color(t.blocked)
      .child(div().size(6).rounded_full().bg(t.blocked))
      .child(label);
  }
  if (status === "working") {
    return h_flex().h(22).px(8).gap(5).flex_none().items_center().rounded_full()
      .bg(t.surface).border_1().border_color(t.border)
      .text_size(11.5).font_medium().text_color(t.working)
      .child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900))
      .child(label);
  }
  if (status === "done") {
    return h_flex().h(22).px(8).gap(5).flex_none().items_center().rounded_full()
      .bg(t.done + "20").text_size(11.5).font_medium().text_color(t.done)
      .child(div().size(6).rounded_full().bg(t.done))
      .child(label);
  }
  return h_flex().h(22).px(8).gap(5).flex_none().items_center().rounded_full()
    .bg(t.surface).border_1().border_color(t.border)
    .text_size(11.5).text_color(t.muted)
    .child(div().size(6).rounded_full().border(1.5).border_color(t.idle ?? t.dim))
    .child(label);
}

function card(t, rows) {
  return v_flex().w_full().rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .children(rows.map((row, i) => (i ? row.border_t(1).border_color(t.border) : row)));
}

export class AgentDetails {
  constructor(target, cx) {
    this.target = target ?? {};
    this.scroll = ScrollHandle.new();
    this.focus = cx.focus_handle();
    this.focus.focus();
    this.copiedKey = null;
    this.copiedSeq = 0;
    this.hoveredKey = null;
    this.showLabels = false;
    this.probeState = "loading"; // loading | done | error
    this.probeError = null;
    this.targetHome = "";
    this.probedSid = "";
    this.probedSidSource = "";
    this.probedTitle = "";
    this.files = [];

    if (!checking()) this.probeDisk(cx);
    else this.probeState = "done";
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
    const spaceId = this.target.space || agent?.space || allSpaces.find(s => s.tabs.some(tb => tb.id === (this.target.tab || pane?.tab)))?.id || null;
    const space = spaceId ? allSpaces.find(s => s.id === spaceId) ?? null : null;
    const tabId = this.target.tab || agent?.tab || pane?.tab || null;
    const tab = tabId && space ? space.tabs.find(tb => tb.id === tabId) ?? null : null;

    return { termAddr, term, agent, pane, space, tab };
  }

  probeDisk(cx) {
    const { term, agent, pane, space } = this.snapshot();
    const appKey = appKeyFor(agent, pane, term);
    const argvSidRaw = sessionIdFromArgv(term?.foreground?.argv) || sessionIdFromArgv(term?.argv);
    const argvSid = SAFE_SID.test(argvSidRaw) ? argvSidRaw : "";
    const labelSidRaw = term?.labels?.["herdr.session_id"]?.trim() || "";
    const labelSid = SAFE_SID.test(labelSidRaw) ? labelSidRaw : "";
    const labelApp = normalizeAppTag(term?.labels?.["herdr.session_app"]);
    const labelFile = term?.labels?.["herdr.session_file"]?.trim() || "";
    const fgPidRaw = term?.foreground?.pid ? String(term.foreground.pid) : "";
    const fgPid = SAFE_PID.test(fgPidRaw) ? fgPidRaw : "";
    const createdSec = Number.isFinite(Number(term?.created_ms)) ? String(Math.floor(Number(term.created_ms) / 1000)) : "";
    const machine = space?.machine ?? (term?.address?.includes("/") ? term.address.split("/")[0] : null);

    cx.spawn(async cx => {
      try {
        const res = await exec("sh", ["-c", PROBE_SCRIPT, "_", appKey, argvSid, labelSid, labelApp, labelFile, fgPid, createdSec], { on: machine, timeout: 6000 });
        if (res.code !== 0) {
          this.probeState = "error";
          this.probeError = (res.stderr || `exit ${res.code}`).trim().slice(0, 160);
          cx.notify();
          return;
        }
        const files = [];
        for (const line of (res.stdout || "").split(/\r?\n/)) {
          if (!line) continue;
          const parts = line.split("\t");
          if (parts[0] === "HOME" && parts[1]) {
            this.targetHome = parts[1];
          } else if (parts[0] === "SID" && parts[1] && SAFE_SID.test(parts[1])) {
            this.probedSid = parts[1];
            this.probedSidSource = parts[2] || "";
          } else if (parts[0] === "TITLE" && parts[1]) {
            this.probedTitle = parts.slice(1).join("\t").trim();
          } else if (parts[0] === "FILE" && parts[2]) {
            files.push({
              kind: parts[1] || "File",
              path: parts[2],
              size: Number(parts[3]) || 0,
              mtimeMs: (Number(parts[4]) || 0) * 1000,
              isDir: parts[5] === "1",
            });
          }
        }
        this.files = files;
        this.probeState = "done";
      } catch (e) {
        this.probeState = "error";
        this.probeError = String(e?.message ?? e).slice(0, 160);
      }
      cx.notify();
    });
  }

  copy(key, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    const seq = ++this.copiedSeq;
    this.copiedKey = key;
    cx.notify();
    cx.timer.after(1400, cx => {
      if (this.copiedSeq !== seq) return;
      this.copiedKey = null;
      cx.notify();
    });
  }

  copyCue(t, key, idleText = "") {
    if (this.copiedKey === key) {
      return h_flex().gap(3).flex_none().items_center().text_size(11).font_medium().text_color(t.done)
        .child(icon("check", 11))
        .child("Copied");
    }
    if (this.hoveredKey === key) {
      return div().flex_none().text_size(11).font_medium().text_color(t.accent).child("Copy");
    }
    if (idleText) {
      return div().flex_none().text_size(11).text_color(t.dim).child(idleText);
    }
    return null;
  }

  kvRow(t, mono, { key, label, value, copyValue = null, isMono = false, muted = false, tip = null, idleRight = "" }) {
    const canCopy = Boolean(copyValue ?? (muted ? "" : value));
    const cue = canCopy ? this.copyCue(t, key, idleRight) : (idleRight ? div().flex_none().text_size(11).text_color(t.dim).child(idleRight) : null);
    return h_flex().id(`detail-row-${key}`).px(12).py(8).gap(12).items_center()
      .when(canCopy, el => el.cursor_pointer().hover(s => s.bg(t.hover))
        .on_hover((over, cx) => {
          if (over) this.hoveredKey = key;
          else if (this.hoveredKey === key) this.hoveredKey = null;
          cx.notify();
        })
        .on_click((_e, cx) => this.copy(key, copyValue ?? value, cx)))
      .tooltip(tip ?? (canCopy ? `Click to copy: ${copyValue ?? value}` : value))
      .child(div().w(84).flex_none().text_size(12).text_color(t.muted).child(label))
      .child(div().flex_1().min_w(0).truncate()
        .when(isMono, el => el.font_family(mono).text_size(11.5))
        .when(!isMono, el => el.text_size(12.5))
        .text_color(muted ? t.dim : t.foreground)
        .child(value))
      .when(Boolean(cue), el => el.child(cue));
  }

  sectionHeader(t, title, rightText = "") {
    return h_flex().px(2).pb(6).items_center().justify_between()
      .child(div().text_size(12).font_semibold().text_color(t.muted).child(title))
      .when(Boolean(rightText), el => el.child(div().text_size(11).text_color(t.dim).child(rightText)));
  }

  render(t) {
    const mono = settings()?.font_family ?? "JetBrains Mono";
    const { termAddr, term, agent, pane, space, tab } = this.snapshot();
    const program = agent?.program ?? pane?.program ?? term?.program ?? null;
    const status = agent?.status ?? pane?.status ?? term?.status ?? null;
    const argvSid = sessionIdFromArgv(term?.foreground?.argv) || sessionIdFromArgv(term?.argv);
    const sid = this.probedSid || argvSid;
    const sidSource = this.probedSid ? this.probedSidSource : (argvSid ? "argv" : "");
    const sessionTitle = this.probedTitle
      || term?.labels?.["herdr.session_title"]?.trim()
      || term?.report?.title?.trim()
      || (termAddr ? cachedTitleFor(termAddr, sid) : "")
      || "";
    const manualName = pane?.name?.trim() || agent?.pane_name?.trim() || (tab?.named ? tab.name : "");
    const liveTitle = (pane?.title || agent?.title || "").replace(/^(?:[\p{Emoji}\uFE0F\u2800-\u28FFπ]+\s*)+/u, "").trim();
    const headerTitle = manualName || sessionTitle || (liveTitle && !/^\/|~/.test(liveTitle) ? liveTitle : "") || program?.name || termAddr || "Conversation";
    const cwd = term?.foreground?.cwd || pane?.cwd || term?.cwd || "";
    const fgCmd = Array.isArray(term?.foreground?.argv) && term.foreground.argv.length
      ? term.foreground.argv.join(" ")
      : (Array.isArray(term?.argv) ? term.argv.join(" ") : "");
    const machine = space?.machine ?? (termAddr?.includes("/") ? termAddr.split("/")[0] : null);
    const labels = term?.labels && typeof term.labels === "object"
      ? Object.entries(term.labels).sort(([a], [b]) => a.localeCompare(b))
      : [];

    const pic = program?.icon
      ? (program.tint ? svg(program.icon).size(18).flex_none().text_color(t.foreground) : image(program.icon).size(18).flex_none())
      : icon("terminal", 16).text_color(t.muted);

    const close = () => {
      const id = props()?.overlay;
      if (id) closeOverlay(id);
    };

    const subtitle = [
      program?.name,
      termAddr,
      term?.turn != null ? `turn ${term.turn}` : null,
      machine ?? "This computer",
    ].filter(Boolean).join(" · ");

    const pill = statusPill(t, status);

    const sidValue = sid || (this.probeState === "loading" ? "Inspecting…" : "Not reported");
    const sessionRows = [
      v_flex().id("detail-row-sid").px(12).py(10).gap(3)
        .when(Boolean(sid), el => el.cursor_pointer().hover(s => s.bg(t.hover))
          .on_hover((over, cx) => {
            if (over) this.hoveredKey = "sid";
            else if (this.hoveredKey === "sid") this.hoveredKey = null;
            cx.notify();
          })
          .on_click((_e, cx) => this.copy("sid", sid, cx))
          .tooltip(`Click to copy Session ID: ${sid}`))
        .child(h_flex().items_center().justify_between()
          .child(div().text_size(11.5).text_color(t.muted).child("Session ID"))
          .when(Boolean(sid), el => el.child(this.copyCue(t, "sid", sidSource ? `via ${sidSource}` : ""))))
        .child(div().min_w(0).truncate()
          .when(Boolean(sid), el => el.font_family(mono).text_size(12.5).font_medium().text_color(t.foreground))
          .when(!sid, el => el.text_size(12.5).text_color(t.dim))
          .child(sidValue)),
    ];
    if (sessionTitle && sessionTitle !== headerTitle) {
      sessionRows.push(this.kvRow(t, mono, { key: "stitle", label: "Session title", value: sessionTitle }));
    }

    let diskBlock;
    if (this.probeState === "loading") {
      diskBlock = card(t, [
        h_flex().px(12).py(12).gap(8).items_center().text_size(12).text_color(t.muted)
          .child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900))
          .child("Inspecting session files on disk…"),
      ]);
    } else if (this.probeState === "error") {
      diskBlock = card(t, [
        div().px(12).py(10).text_size(12).text_color(t.blocked).child(`Disk probe unavailable: ${this.probeError}`),
      ]);
    } else if (!this.files.length) {
      diskBlock = card(t, [
        div().px(12).py(10).text_size(12).text_color(t.dim)
          .child(sid
            ? `No matching session files found on disk for ${sid}.`
            : "No Session ID detected for this process yet."),
      ]);
    } else {
      diskBlock = card(t, this.files.map((f, i) => {
        const key = `file-${i}`;
        const meta = [f.isDir ? "dir" : formatBytes(f.size), f.mtimeMs ? formatTime(f.mtimeMs) : ""].filter(Boolean).join(" · ");
        const cue = this.copyCue(t, key, meta);
        const displayPath = tildePath(f.path, this.targetHome);
        return h_flex().id(`detail-row-${key}`).px(12).py(9).gap(10).items_start().cursor_pointer()
          .hover(s => s.bg(t.hover))
          .on_hover((over, cx) => {
            if (over) this.hoveredKey = key;
            else if (this.hoveredKey === key) this.hoveredKey = null;
            cx.notify();
          })
          .on_click((_e, cx) => this.copy(key, f.path, cx))
          .tooltip(`Click to copy full path:\n${f.path}${f.mtimeMs ? `\nModified: ${formatFullTime(f.mtimeMs)}` : ""}`)
          .child(div().pt(2).flex_none().text_color(t.muted).child(icon(f.isDir ? "folder" : "file-text", 14)))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(h_flex().gap(8).items_center().justify_between()
              .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(f.kind))
              .when(Boolean(cue), el => el.child(cue)))
            .child(div().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(t.muted).child(displayPath)));
      }));
    }

    const runtimeRows = [];
    if (cwd) {
      runtimeRows.push(this.kvRow(t, mono, {
        key: "cwd",
        label: "Working dir",
        value: tildePath(cwd, this.targetHome),
        copyValue: cwd,
        isMono: true,
      }));
    }
    if (fgCmd) {
      runtimeRows.push(this.kvRow(t, mono, {
        key: "cmd",
        label: "Command",
        value: fgCmd,
        copyValue: fgCmd,
        isMono: true,
      }));
    }
    const metaBits = [
      space?.name ? `space ${space.name}` : null,
      tab ? `tab ${tab.name}` : null,
      term?.foreground?.pid ? `pid ${term.foreground.pid}` : (term?.pid ? `pid ${term.pid}` : null),
      term?.created_ms ? `started ${formatTime(term.created_ms)}` : null,
    ].filter(Boolean).join(" · ");
    if (metaBits) {
      runtimeRows.push(this.kvRow(t, mono, {
        key: "meta",
        label: "Context",
        value: metaBits,
        copyValue: termAddr || "",
        idleRight: termAddr ? `id ${termAddr}` : "",
        tip: [
          termAddr ? `Terminal: ${termAddr}` : null,
          pane?.pane ? `Pane: ${pane.pane}` : null,
          term?.created_ms ? `Created: ${formatFullTime(term.created_ms)}` : null,
          term?.status_ms ? `Updated: ${formatFullTime(term.status_ms)}` : null,
        ].filter(Boolean).join("\n"),
      }));
    }

    return v_flex().id("agent-details-dialog").track_focus(this.focus)
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          close();
          cx.stop_propagation();
        }
      })
      .child(h_flex().px(18).py(14).gap(12).flex_none().items_center().border_b(1).border_color(t.border)
        .child(h_flex().size(34).flex_none().items_center().justify_center().rounded(9)
          .bg(t.surface).border_1().border_color(t.border).child(pic))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().min_w(0).truncate().text_size(14.5).font_semibold().text_color(t.foreground).child(headerTitle))
          .child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(subtitle)))
        .when(Boolean(pill), el => el.child(pill))
        .child(h_flex().id("details-close").size(26).flex_none().items_center().justify_center().rounded(7)
          .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .tooltip("Close (Esc)").on_click(close).child(icon("x", 14))))
      .child(v_flex().id("details-scroll").flex_1().min_h(0).px(18).py(14).gap(14)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .child(v_flex().child(this.sectionHeader(t, "Session")).child(card(t, sessionRows)))
        .child(v_flex().child(this.sectionHeader(t, "Disk records", this.files.length ? `${this.files.length} items` : "")).child(diskBlock))
        .when(runtimeRows.length > 0, el => el.child(v_flex().child(this.sectionHeader(t, "Runtime")).child(card(t, runtimeRows))))
        .when(labels.length > 0, el => el.child(
          v_flex().gap(6)
            .child(h_flex().id("details-labels-toggle").px(2).py(2).gap(5).items_center().cursor_pointer()
              .text_size(12).font_medium().text_color(t.dim).hover(s => s.text_color(t.foreground))
              .on_click((_e, cx) => { this.showLabels = !this.showLabels; cx.notify(); })
              .child(icon(this.showLabels ? "chevron-down" : "chevron-right", 12))
              .child(`Raw labels (${labels.length})`))
            .when(this.showLabels, sec => sec.child(card(t, labels.map(([k, v], i) =>
              this.kvRow(t, mono, { key: `lbl-${i}`, label: k, value: String(v), isMono: true }),
            )))),
        )));
  }
}
