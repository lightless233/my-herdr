import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, exec, focused, notify, openOverlay, panes, props, run, settings, spaces, terminals } from "herdr";
import { SAFE_PID, SAFE_SID, appKeyFor, normalizeAppTag, sessionIdFromArgv } from "./details.js";
import {
  agyBinaryFromTerm,
  extractAgyLaunchSpec,
  launchAgyConversation,
  readForkStore,
  recordForkEdge,
  runAgyFork,
} from "./fork.js";

export const TREE_PROBE_SCRIPT = String.raw`
known_sid="$1"
argv_sid="$2"
label_sid="$3"
label_app="$4"
fgpid="$5"
edges_json="$6"
live_pids_json="$7"

if ! command -v python3 >/dev/null 2>&1; then
  printf 'ERR\tNO_PYTHON\tpython3 is required to inspect Antigravity conversation history\n'
  exit 0
fi

python3 - "$known_sid" "$argv_sid" "$label_sid" "$label_app" "$fgpid" "$edges_json" "$live_pids_json" <<'PY'
import json, os, re, sqlite3, subprocess, sys

known_sid, argv_sid, label_sid, label_app, fgpid, edges_json, live_pids_json = sys.argv[1:8]
HOME = os.path.expanduser("~")
BASE = os.path.join(HOME, ".gemini", "antigravity-cli")
CONV_DIR = os.path.join(BASE, "conversations")
BRAIN_DIR = os.path.join(BASE, "brain")
SUMMARIES_DB = os.path.join(BASE, "conversation_summaries.db")
UUID_RE = re.compile(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.S)
META_RE = re.compile(r"<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>", re.S)

def emit(obj):
    print("JSON\t" + json.dumps(obj, ensure_ascii=False, separators=(",", ":")))

def conv_db_path(sid):
    return os.path.join(CONV_DIR, f"{sid}.db") if sid else ""

def has_conv_db(sid):
    return bool(sid) and os.path.isfile(conv_db_path(sid))

def build_children_map():
    children = {}
    try:
        out = subprocess.check_output(["ps", "-eo", "pid=,ppid="], text=True, stderr=subprocess.DEVNULL)
        for line in out.splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                children.setdefault(parts[1], []).append(parts[0])
    except Exception:
        pass
    return children

def collect_pids(root_pid, children_map):
    if not root_pid or not str(root_pid).isdigit():
        return []
    r = str(root_pid)
    if not os.path.isdir(f"/proc/{r}"):
        return []
    out = [r]
    for k in children_map.get(r, []):
        out.append(k)
        for g in children_map.get(k, []):
            out.append(g)
    return out

def scan_pid_fds(root_pid, children_map):
    lock_sid = ""
    db_sid = ""
    for p in collect_pids(root_pid, children_map):
        fd_dir = f"/proc/{p}/fd"
        try:
            names = os.listdir(fd_dir)
        except Exception:
            continue
        for name in names:
            try:
                target = os.readlink(os.path.join(fd_dir, name))
            except Exception:
                continue
            if target.endswith(".lock") and "/.gemini/antigravity-cli/presence/" in target:
                m = UUID_RE.search(os.path.basename(target))
                if m:
                    lock_sid = m.group(1)
            elif target.endswith(".db") and "/.gemini/antigravity-cli/conversations/" in target:
                m = UUID_RE.search(os.path.basename(target))
                if m:
                    db_sid = m.group(1)
    return lock_sid, db_sid

def clean_text(raw, limit=180):
    if not isinstance(raw, str):
        return ""
    s = raw.strip()
    if not s:
        return ""
    s = re.sub(r"\[([^\]]+)\]\(file://[^)]+\)", r"\1", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > limit:
        return s[: limit - 1].rstrip() + "…"
    return s

def extract_user_text(raw):
    if not isinstance(raw, str):
        return ""
    m = USER_REQ_RE.search(raw)
    body = m.group(1) if m else META_RE.sub("", raw)
    return clean_text(body, 180)

def parse_transcript(sid):
    path = os.path.join(BRAIN_DIR, sid, ".system_generated", "logs", "transcript.jsonl")
    unavailable = {"hasTranscript": False, "minStepIndex": None, "maxStepIndex": None, "turns": []}
    turns = []
    cur = None
    min_step = None
    max_step = None
    pending_compact = False
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                except Exception:
                    continue
                step = row.get("step_index")
                if isinstance(step, int):
                    if min_step is None or step < min_step:
                        min_step = step
                    if max_step is None or step > max_step:
                        max_step = step
                rtype = row.get("type")
                if rtype == "CHECKPOINT":
                    if cur is not None:
                        cur["compacted"] = True
                    else:
                        pending_compact = True
                    continue
                if rtype == "USER_INPUT":
                    txt = extract_user_text(row.get("content") or "")
                    cur = {
                        "userStep": step if isinstance(step, int) else -1,
                        "replyStep": None,
                        "createdAt": row.get("created_at") or "",
                        "replyAt": "",
                        "userPreview": txt or "(empty prompt)",
                        "replyPreview": "",
                        "toolCount": 0,
                        "model": "",
                        "compacted": pending_compact,
                    }
                    pending_compact = False
                    turns.append(cur)
                elif rtype == "PLANNER_RESPONSE":
                    if cur is None:
                        continue
                    tcalls = row.get("tool_calls")
                    if isinstance(tcalls, list) and tcalls:
                        cur["toolCount"] += len(tcalls)
                    model = row.get("model") or ""
                    if model:
                        cur["model"] = model
                    content = row.get("content") or ""
                    if not tcalls and isinstance(content, str) and content.strip():
                        if isinstance(step, int):
                            cur["replyStep"] = step
                        cur["replyPreview"] = clean_text(content, 200)
                        cur["replyAt"] = row.get("created_at") or cur["createdAt"]
    except FileNotFoundError:
        return unavailable
    except Exception as exc:
        return {**unavailable, "transcriptError": str(exc)[:180]}
    return {
        "hasTranscript": True,
        "minStepIndex": min_step,
        "maxStepIndex": max_step,
        "turns": turns,
    }

def query_summaries(sids):
    res = {}
    if not sids or not os.path.isfile(SUMMARIES_DB):
        return res
    try:
        conn = sqlite3.connect(f"file:{SUMMARIES_DB}?mode=ro", uri=True, timeout=1.0)
        qmarks = ",".join("?" for _ in sids)
        rows = conn.execute(
            f"SELECT conversation_id, title, step_count, last_modified_time FROM conversation_summaries WHERE conversation_id IN ({qmarks})",
            list(sids),
        ).fetchall()
        conn.close()
        for cid, title, step_count, mtime in rows:
            res[cid] = {
                "summaryTitle": (title or "").strip(),
                "summarySteps": int(step_count or 0),
                "summaryModified": str(mtime or ""),
            }
    except Exception:
        pass
    return res

try:
    raw_edges = json.loads(edges_json) if edges_json else {}
    edges = {}
    for cid, edge in raw_edges.items():
        parent = edge.get("parentId") if isinstance(edge, dict) else edge
        if isinstance(parent, str) and parent:
            edges[cid] = parent
except Exception:
    edges = {}

try:
    live_pids = json.loads(live_pids_json) if live_pids_json else []
    if not isinstance(live_pids, list):
        live_pids = []
except Exception:
    live_pids = []

children_map = build_children_map()
live_sid_by_addr = {}
for pair in live_pids:
    if not isinstance(pair, list) or len(pair) != 2:
        continue
    addr, pid = str(pair[0]), str(pair[1])
    lsid, dsid = scan_pid_fds(pid, children_map)
    chosen = lsid if has_conv_db(lsid) else (dsid if has_conv_db(dsid) else lsid or dsid)
    if chosen:
        live_sid_by_addr[addr] = chosen

# Resolve target sessionId
target_sid = ""
if known_sid and (has_conv_db(known_sid) or known_sid in edges or known_sid in edges.values()):
    target_sid = known_sid

if not target_sid:
    lock_sid, db_sid = scan_pid_fds(fgpid, children_map)
    if has_conv_db(lock_sid):
        target_sid = lock_sid
    elif has_conv_db(db_sid):
        target_sid = db_sid
    elif label_sid and (not label_app or label_app == "antigravity") and has_conv_db(label_sid):
        target_sid = label_sid
    elif has_conv_db(argv_sid):
        target_sid = argv_sid

if not target_sid:
    emit({
        "ok": False,
        "home": HOME,
        "error": "No saved Antigravity conversation found for this terminal yet (send at least one message first).",
        "liveSidByAddr": live_sid_by_addr,
    })
    sys.exit(0)

# Walk UP to root (cycle-safe)
root_sid = target_sid
seen_up = {root_sid}
while True:
    pid = edges.get(root_sid)
    if not pid or pid in seen_up:
        break
    seen_up.add(pid)
    root_sid = pid

# Walk DOWN all descendants from root (cycle-safe)
children_by_parent = {}
for cid, parent in edges.items():
    children_by_parent.setdefault(parent, []).append(cid)

family = []
seen_down = set()
stack = [root_sid]
while stack:
    cur_sid = stack.pop()
    if cur_sid in seen_down:
        continue
    seen_down.add(cur_sid)
    family.append(cur_sid)
    for ch in reversed(children_by_parent.get(cur_sid, [])):
        if ch not in seen_down:
            stack.append(ch)

summaries = query_summaries(family)
nodes = {}
for sid in family:
    dbp = conv_db_path(sid)
    db_exists = os.path.isfile(dbp)
    db_size = 0
    db_mtime_ms = 0
    if db_exists:
        try:
            st = os.stat(dbp)
            db_size = int(st.st_size)
            db_mtime_ms = int(st.st_mtime * 1000)
        except Exception:
            pass
    tr = parse_transcript(sid)
    sm = summaries.get(sid, {})
    nodes[sid] = {
        "sid": sid,
        "dbExists": db_exists,
        "dbSize": db_size,
        "dbMtimeMs": db_mtime_ms,
        "summaryTitle": sm.get("summaryTitle", ""),
        "summarySteps": sm.get("summarySteps", 0),
        **tr,
    }

emit({
    "ok": True,
    "home": HOME,
    "rootSid": root_sid,
    "targetSid": target_sid,
    "liveSidByAddr": live_sid_by_addr,
    "nodes": nodes,
})
PY
`;

export function parseStepNumber(msgId) {
  if (typeof msgId !== "string") return null;
  const m = msgId.match(/^step-(\d+)$/);
  return m ? Number(m[1]) : null;
}

export function inferForkAfterStep(childDisk, parentDisk, edge) {
  const explicit = parseStepNumber(edge?.forkMessageId);
  if (explicit !== null) return explicit;
  const parentTurns = parentDisk?.turns ?? [];
  const completed = parentTurns.filter(t => typeof t.replyStep === "number");
  if (!completed.length) return null;
  const minChild = childDisk?.minStepIndex;
  if (typeof minChild === "number") {
    let best = null;
    for (const t of completed) {
      if (t.replyStep < minChild) best = t.replyStep;
    }
    if (best !== null) return best;
  }
  return completed[completed.length - 1].replyStep;
}

export function buildFamilyModel({ rootSid, targetSid, storeEdges = {}, diskNodes = {}, liveBySid = new Map() }) {
  if (!rootSid) return { rootSid: null, targetSid: null, nodesBySid: new Map(), rows: [], liveCount: 0, closedCount: 0 };

  const childrenMap = new Map();
  for (const [cid, edge] of Object.entries(storeEdges)) {
    if (!edge?.parentId) continue;
    if (!childrenMap.has(edge.parentId)) childrenMap.set(edge.parentId, []);
    childrenMap.get(edge.parentId).push(cid);
  }

  const nodesBySid = new Map();
  const visited = new Set();

  const ensureNode = (sid, parentId, depth) => {
    const edge = storeEdges[sid] ?? null;
    const disk = diskNodes[sid] ?? null;
    const parentDisk = parentId ? (diskNodes[parentId] ?? null) : null;
    const live = liveBySid.get(sid) ?? null;
    const forkAfterStep = parentId ? inferForkAfterStep(disk, parentDisk, edge) : null;
    const firstPrompt = disk?.turns?.[0]?.userPreview || "";
    const title = live?.title
      || disk?.summaryTitle
      || edge?.sourceTitle
      || firstPrompt
      || sid.slice(0, 8);
    const dbExists = disk ? Boolean(disk.dbExists) : Boolean(live);
    const status = live ? live.status : (dbExists ? "closed" : "deleted");
    const node = {
      sid,
      shortSid: sid.slice(0, 8),
      parentId,
      depth,
      edge,
      disk,
      live,
      status,
      dbExists,
      title,
      forkAfterStep,
      ownTurns: disk?.turns ?? [],
      hasTranscript: Boolean(disk?.hasTranscript),
      cwd: live?.cwd || edge?.cwd || "",
      machine: live?.machine ?? edge?.machine ?? null,
      spaceId: live?.spaceId || edge?.space || null,
      forkedAt: edge?.forkedAt ?? disk?.dbMtimeMs ?? 0,
      directChildren: [],
    };
    nodesBySid.set(sid, node);
    return node;
  };

  const rows = [];
  const walk = (sid, parentId, depth, leadLines, isLast) => {
    if (visited.has(sid)) return;
    visited.add(sid);
    const node = ensureNode(sid, parentId, depth);
    const lines = depth === 0 ? [] : [...leadLines, isLast ? "└" : "├"];
    rows.push({ node, lines, depth });

    const rawKids = (childrenMap.get(sid) ?? []).filter(cid => !visited.has(cid));
    rawKids.sort((a, b) => {
      const sa = inferForkAfterStep(diskNodes[a], diskNodes[sid], storeEdges[a]) ?? Number.MAX_SAFE_INTEGER;
      const sb = inferForkAfterStep(diskNodes[b], diskNodes[sid], storeEdges[b]) ?? Number.MAX_SAFE_INTEGER;
      if (sa !== sb) return sa - sb;
      return (storeEdges[a]?.forkedAt ?? 0) - (storeEdges[b]?.forkedAt ?? 0);
    });
    const nextLead = depth === 0 ? [] : [...leadLines, isLast ? "" : "│"];
    rawKids.forEach((cid, i) => {
      walk(cid, sid, depth + 1, nextLead, i === rawKids.length - 1);
      const childNode = nodesBySid.get(cid);
      if (childNode) node.directChildren.push(childNode);
    });
  };

  walk(rootSid, null, 0, [], true);

  let liveCount = 0;
  let closedCount = 0;
  for (const { node } of rows) {
    if (node.live) liveCount++;
    else closedCount++;
  }
  return { rootSid, targetSid, nodesBySid, rows, liveCount, closedCount };
}

export function buildBranchTimeline(sid, model) {
  const target = model?.nodesBySid?.get(sid);
  if (!target) return { items: [], totalTurns: 0, ownTurnCount: 0, inheritedCount: 0, latestModel: "" };

  const chain = [];
  const seen = new Set();
  let cur = target;
  while (cur && !seen.has(cur.sid)) {
    seen.add(cur.sid);
    chain.push(cur);
    cur = cur.parentId ? model.nodesBySid.get(cur.parentId) : null;
  }
  chain.reverse();

  const items = [];
  let displayIndex = 0;
  let latestModel = "";
  let inheritedCount = 0;

  const kidsByStep = new Map();
  const unattachedKids = [];
  for (const ch of target.directChildren) {
    if (typeof ch.forkAfterStep === "number") {
      if (!kidsByStep.has(ch.forkAfterStep)) kidsByStep.set(ch.forkAfterStep, []);
      kidsByStep.get(ch.forkAfterStep).push(ch);
    } else {
      unattachedKids.push(ch);
    }
  }

  for (let ci = 0; ci < chain.length; ci++) {
    const node = chain[ci];
    const isSelf = ci === chain.length - 1;
    const nextChild = isSelf ? null : chain[ci + 1];
    const capStep = nextChild ? nextChild.forkAfterStep : null;

    if (isSelf && chain.length > 1) {
      const parentNode = chain[ci - 1];
      const afterLabel = inheritedCount > 0 ? `after Turn ${inheritedCount}` : "from parent";
      items.push({
        kind: "divider",
        key: `div-${parentNode.sid}-${node.sid}`,
        parentTitle: parentNode.title,
        parentSid: parentNode.sid,
        text: `Forked from ${parentNode.title} ${afterLabel}`,
      });
    }

    const turns = node.ownTurns ?? [];
    for (const t of turns) {
      if (!isSelf && typeof capStep === "number") {
        if (typeof t.userStep === "number" && t.userStep > capStep) continue;
        if (typeof t.replyStep === "number" && t.replyStep > capStep) continue;
      }
      displayIndex++;
      if (!isSelf) inheritedCount++;
      if (t.model) latestModel = t.model;
      const replyStep = typeof t.replyStep === "number" ? t.replyStep : null;
      const attached = replyStep !== null && kidsByStep.has(replyStep) ? [...kidsByStep.get(replyStep)] : [];
      if (replyStep !== null && kidsByStep.has(replyStep)) kidsByStep.delete(replyStep);
      items.push({
        kind: "turn",
        key: `${node.sid}:${t.userStep}:${replyStep ?? "live"}`,
        displayIndex,
        inherited: !isSelf,
        ownerSid: node.sid,
        ownerDbExists: node.dbExists,
        userStep: t.userStep,
        replyStep,
        messageId: replyStep !== null ? `step-${replyStep}` : null,
        forkable: replyStep !== null,
        createdAt: t.createdAt || "",
        userPreview: t.userPreview || "",
        replyPreview: t.replyPreview || "",
        toolCount: Number(t.toolCount) || 0,
        model: t.model || "",
        compacted: Boolean(t.compacted),
        childBranches: attached,
      });
    }
  }

  const leftovers = [...unattachedKids, ...[...kidsByStep.values()].flat()];
  if (leftovers.length) {
    const lastCompleted = [...items].reverse().find(x => x.kind === "turn" && x.forkable);
    if (lastCompleted) {
      lastCompleted.childBranches.push(...leftovers);
    } else {
      items.push({
        kind: "orphan-branches",
        key: `kids-${target.sid}`,
        branches: leftovers,
      });
    }
  }

  return {
    items,
    totalTurns: displayIndex,
    ownTurnCount: displayIndex - inheritedCount,
    inheritedCount,
    latestModel,
  };
}

// Build a single unified pi `/tree` style DAG of turns + branch leaves across the whole family.
export function buildUnifiedPiTree(model, { filterMode = "all", query = "", expandedSpans = new Set() } = {}) {
  const rootBranch = model?.rootSid ? model.nodesBySid.get(model.rootSid) : null;
  if (!rootBranch) return { rows: [], totalNodes: 0, matchedNodes: 0 };

  const visitedBranches = new Set();

  const buildBranchSubtree = (branch, turnBase) => {
    if (visitedBranches.has(branch.sid)) return null;
    visitedBranches.add(branch.sid);

    const turns = branch.ownTurns ?? [];
    const directKids = branch.directChildren ?? [];

    if (!turns.length) {
      const childRoots = directKids
        .map(ch => buildBranchSubtree(ch, turnBase))
        .filter(Boolean);
      return {
        kind: "branch-head",
        key: `pi-head:${branch.sid}`,
        branch,
        displayIndex: turnBase,
        isBranchStart: branch.depth > 0,
        isBranchTip: true,
        forkable: Boolean(branch.dbExists),
        messageId: "",
        userPreview: branch.depth > 0 ? `New branch · ${branch.title}` : branch.title,
        replyPreview: branch.disk?.transcriptError || (branch.depth > 0 && branch.dbExists
          ? "Forked here — no new turns yet"
          : (branch.hasTranscript ? "No turns recorded yet" : "No local transcript on disk")),
        createdAt: "",
        toolCount: 0,
        compacted: false,
        children: childRoots,
      };
    }

    // Map each direct child branch to the own turn index where it forked off
    const kidsAtIdx = new Map();
    const lastCompletedIdx = (() => {
      for (let i = turns.length - 1; i >= 0; i--) {
        if (typeof turns[i].replyStep === "number") return i;
      }
      return turns.length - 1;
    })();

    for (const ch of directKids) {
      let attachIdx = lastCompletedIdx;
      if (typeof ch.forkAfterStep === "number") {
        const exact = turns.findIndex(t => t.replyStep === ch.forkAfterStep);
        if (exact >= 0) {
          attachIdx = exact;
        } else {
          let best = -1;
          for (let i = 0; i < turns.length; i++) {
            if (typeof turns[i].replyStep === "number" && turns[i].replyStep <= ch.forkAfterStep) best = i;
          }
          if (best >= 0) attachIdx = best;
        }
      }
      if (!kidsAtIdx.has(attachIdx)) kidsAtIdx.set(attachIdx, []);
      kidsAtIdx.get(attachIdx).push(ch);
    }

    const turnNodes = turns.map((t, i) => {
      const replyStep = typeof t.replyStep === "number" ? t.replyStep : null;
      return {
        kind: "turn",
        key: `pi:${branch.sid}:${t.userStep}:${replyStep ?? "live"}`,
        branch,
        turn: t,
        displayIndex: turnBase + i + 1,
        isBranchStart: i === 0 && branch.depth > 0,
        isBranchTip: i === turns.length - 1,
        forkable: replyStep !== null && Boolean(branch.dbExists),
        messageId: replyStep !== null ? `step-${replyStep}` : null,
        userPreview: t.userPreview || "",
        replyPreview: t.replyPreview || "",
        createdAt: t.createdAt || "",
        toolCount: Number(t.toolCount) || 0,
        model: t.model || "",
        compacted: Boolean(t.compacted),
        children: [],
      };
    });

    for (let i = 0; i < turnNodes.length; i++) {
      const node = turnNodes[i];
      if (i + 1 < turnNodes.length) {
        node.children.push(turnNodes[i + 1]);
      }
      const forkedKids = kidsAtIdx.get(i) ?? [];
      for (const ch of forkedKids) {
        const sub = buildBranchSubtree(ch, node.displayIndex);
        if (sub) node.children.push(sub);
      }
    }

    return turnNodes[0];
  };

  const rootNode = buildBranchSubtree(rootBranch, 0);
  if (!rootNode) return { rows: [], totalNodes: 0, matchedNodes: 0 };

  // Compute search / live reachability flags bottom-up
  const q = String(query ?? "").trim().toLowerCase();
  let totalNodes = 0;
  let matchedNodes = 0;

  const annotate = (node) => {
    totalNodes++;
    let hasLiveDesc = Boolean(node.branch.live);
    let selfMatch = true;
    if (q) {
      const hay = `${node.userPreview} ${node.replyPreview} ${node.branch.title} ${node.branch.shortSid} ${node.branch.live?.address ?? ""} ${node.messageId ?? ""}`.toLowerCase();
      selfMatch = hay.includes(q);
    }
    if (selfMatch) matchedNodes++;
    let hasMatchingDesc = selfMatch;
    for (const ch of node.children) {
      const sub = annotate(ch);
      if (sub.hasLiveDesc) hasLiveDesc = true;
      if (sub.hasMatchingDesc) hasMatchingDesc = true;
    }
    node.selfMatch = selfMatch;
    node.hasLiveDesc = hasLiveDesc;
    node.hasMatchingDesc = hasMatchingDesc;
    return node;
  };
  annotate(rootNode);

  // Flatten with pi `/tree` indentation rule:
  // linear single-child continuation on same branch keeps exact same visual column;
  // indentation only increments at fork points (children.length >= 2) or branch transition.
  const rawRows = [];
  const flatten = (node, leadCols, forkGlyph, hasSpineUp) => {
    if (q && !node.hasMatchingDesc) return;
    if (filterMode === "live" && !node.hasLiveDesc) return;

    const visibleKids = node.children.filter(ch => {
      if (q && !ch.hasMatchingDesc) return false;
      if (filterMode === "live" && !ch.hasLiveDesc) return false;
      return true;
    });

    const isForkPoint = visibleKids.length >= 2 || (visibleKids.length === 1 && visibleKids[0].branch.sid !== node.branch.sid);
    const isLinearNext = visibleKids.length === 1 && visibleKids[0].branch.sid === node.branch.sid;

    rawRows.push({
      kind: "node",
      node,
      leadCols,
      forkGlyph, // "" | "├" | "└"
      hasSpineUp,
      hasSpineDown: isLinearNext || isForkPoint,
      isForkPoint,
      isLinearMiddle: !node.isBranchStart && !node.isBranchTip && !isForkPoint && node !== rootNode && !forkGlyph,
    });

    // Once rendered with a forkGlyph, descendants sit one column deeper and carry "│" if more siblings follow.
    const nextLead = forkGlyph
      ? [...leadCols, forkGlyph === "├" ? "│" : ""]
      : [...leadCols];

    if (isLinearNext) {
      flatten(visibleKids[0], nextLead, "", true);
      return;
    }

    if (isForkPoint) {
      visibleKids.forEach((ch, idx) => {
        const last = idx === visibleKids.length - 1;
        flatten(ch, nextLead, last ? "└" : "├", false);
      });
    }
  };

  flatten(rootNode, [], "", false);

  // In "branches" (Key points) filter mode, collapse consecutive linear-middle turns into expandable summary pills
  if (filterMode !== "branches" || q) {
    return { rows: rawRows, totalNodes, matchedNodes };
  }

  const collapsed = [];
  let i = 0;
  while (i < rawRows.length) {
    if (!rawRows[i].isLinearMiddle) {
      collapsed.push(rawRows[i]);
      i++;
      continue;
    }
    let j = i;
    while (j < rawRows.length && rawRows[j].isLinearMiddle && rawRows[j].node.branch.sid === rawRows[i].node.branch.sid) {
      j++;
    }
    const count = j - i;
    const spanKey = `span:${rawRows[i].node.key}:${rawRows[j - 1].node.key}`;
    if (count < 2 || expandedSpans.has(spanKey)) {
      for (let k = i; k < j; k++) collapsed.push(rawRows[k]);
    } else {
      collapsed.push({
        kind: "collapsed-span",
        key: spanKey,
        count,
        firstTurn: rawRows[i].node.displayIndex,
        lastTurn: rawRows[j - 1].node.displayIndex,
        leadCols: rawRows[i].leadCols,
      });
    }
    i = j;
  }

  return { rows: collapsed, totalNodes, matchedNodes };
}

function formatIsoTime(iso) {
  if (!iso || typeof iso !== "string") return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const pad = v => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return hm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

function formatAge(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  const diff = Math.max(0, Date.now() - ms);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h` : `${Math.floor(hrs / 24)}d`;
}

function tildePath(path, userHome) {
  if (!path) return "";
  if (userHome && (path === userHome || path.startsWith(userHome + "/"))) {
    return "~" + path.slice(userHome.length);
  }
  return path.replace(/^\/home\/[^/]+(?=\/|$)/, "~").replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
}

function formatModel(model) {
  if (!model) return "";
  return model.replace(/^gemini-[0-9.]+-/, "").replace(/^gemini-/, "");
}

function statusBadge(t, status, compact = false) {
  if (status === "working") {
    return h_flex().gap(5).flex_none().items_center()
      .when(!compact, el => el.h(22).px(8).rounded_full().bg(t.surface).border_1().border_color(t.border))
      .text_size(11).font_medium().text_color(t.working)
      .child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900))
      .when(!compact, el => el.child("Working"));
  }
  if (status === "blocked") {
    return h_flex().gap(4).flex_none().items_center().rounded_full()
      .when(compact, el => el.h(16).px(5).bg(t.blocked + "26").text_size(10).font_bold().text_color(t.blocked).child("!"))
      .when(!compact, el => el.h(22).px(8).bg(t.blocked + "22").text_size(11).font_semibold().text_color(t.blocked)
        .child(div().size(6).rounded_full().bg(t.blocked)).child("Needs you"));
  }
  if (status === "done") {
    return h_flex().gap(5).flex_none().items_center()
      .when(!compact, el => el.h(22).px(8).rounded_full().bg(t.done + "20").text_size(11).font_medium().text_color(t.done))
      .child(div().size(compact ? 7 : 6).rounded_full().bg(t.done))
      .when(!compact, el => el.child("Done"));
  }
  if (status === "idle") {
    return h_flex().gap(5).flex_none().items_center()
      .when(!compact, el => el.h(22).px(8).rounded_full().bg(t.surface).border_1().border_color(t.border).text_size(11).text_color(t.muted))
      .child(div().size(compact ? 7 : 6).rounded_full().border(1.5).border_color(t.idle ?? t.dim))
      .when(!compact, el => el.child("Idle"));
  }
  if (status === "deleted") {
    return h_flex().gap(4).flex_none().items_center()
      .when(!compact, el => el.h(22).px(8).rounded_full().bg(t.surface).border_1().border_color(t.border))
      .text_size(10.5).text_color(t.dim)
      .child(compact ? "deleted" : "Deleted");
  }
  return h_flex().gap(5).flex_none().items_center()
    .when(!compact, el => el.h(22).px(8).rounded_full().bg(t.surface).border_1().border_color(t.border).text_size(11).text_color(t.dim))
    .child(div().size(compact ? 6 : 5).rounded_full().bg(t.dim).opacity(0.45))
    .when(!compact, el => el.child("Closed"));
}

function branchConnectors(lines, rowH, t) {
  const mid = Math.round(rowH / 2);
  return lines.map((line, idx) => {
    const color = idx === lines.length - 1 ? t.accent + "88" : t.border;
    if (line === "│") {
      return div().self_start().w(12).h(rowH).flex_none().border_l(1.5).border_color(t.border);
    }
    if (line === "├") {
      return div().relative().self_start().w(12).h(rowH).flex_none()
        .border_l(1.5).border_color(color)
        .child(div().absolute().left(0).top(mid - 1).w(10).h(1.5).bg(color));
    }
    if (line === "└") {
      return div().self_start().w(12).h(mid).flex_none()
        .border_l(1.5).border_b(1.5).border_color(color).rounded_bl(5);
    }
    return div().w(12).flex_none();
  });
}

function piTreeRail(leadCols, forkGlyph, rowH, isBranchStart, t) {
  const cols = forkGlyph ? [...leadCols, forkGlyph] : [...leadCols];
  const clamped = cols.length > 5 ? cols.slice(cols.length - 5) : cols;
  const mid = Math.round(rowH / 2);
  return clamped.map((sym, idx) => {
    const isLastCol = idx === clamped.length - 1 && Boolean(forkGlyph);
    const color = isLastCol && isBranchStart ? t.accent + "99" : t.border;
    if (sym === "│") {
      return div().relative().self_start().w(18).h(rowH).flex_none()
        .child(div().absolute().left(8).top(0).bottom(0).w(1.5).bg(t.border));
    }
    if (sym === "├") {
      return div().relative().self_start().w(18).h(rowH).flex_none()
        .child(div().absolute().left(8).top(0).bottom(0).w(1.5).bg(color))
        .child(div().absolute().left(8).top(mid - 1).right(0).h(1.5).bg(color));
    }
    if (sym === "└") {
      return div().relative().self_start().w(18).h(rowH).flex_none()
        .child(div().absolute().left(8).top(0).h(mid + 1).w(10).border_l(1.5).border_b(1.5).border_color(color).rounded_bl(5));
    }
    return div().w(18).flex_none();
  });
}

export function openForkTree(target) {
  openOverlay({
    mod: "unified-side",
    kind: "window",
    key: "fork-tree",
    width: 880,
    height: 600,
    props: { tree: { ...target } },
  });
}

export class ForkTree {
  constructor(target, cx) {
    this.target = target ?? {};
    this.view = this.target.view === "split" ? "split" : "pi"; // "pi" | "split"
    this.focus = cx.focus_handle();
    this.focus.focus();
    // Re-focus once after the triggering context menu popup finishes tearing down.
    if (!checking()) cx.timer.after(60, () => this.focus.focus());

    this.branchScroll = ScrollHandle.new();
    this.turnScroll = ScrollHandle.new();
    this.piScroll = ScrollHandle.new();

    this.searchQuery = "";
    this.searchFocused = false;
    this.searchInput = InputState.new({ value: "", placeholder: "Filter turns, branches, or step IDs…" });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      cx.notify();
    });
    this.searchInput.on("focus", (_e, cx) => { this.searchFocused = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.searchFocused = false; cx.notify(); });

    this.piFilter = "all"; // "all" | "branches" | "live"
    this.expandedSpans = new Set();
    this.selectedPiKey = null;

    this.loadState = "loading"; // loading | done | error
    this.loadError = "";
    this.loadSeq = 0;

    this.targetHome = "";
    this.rootSid = "";
    this.targetSid = "";
    this.selectedSid = this.target.selectedSid || this.target.knownSid || "";
    this.selectedTurnKey = null;

    this.diskNodes = {};
    this.liveSidByAddr = {};

    this.forking = null; // { label: string } | null
    this.copiedSid = false;
    this.copiedSeq = 0;

    if (!checking()) this.load(cx);
    else this.loadState = "done";
  }

  closeSelf() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  resolveContext() {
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
    const machine = space?.machine ?? (termAddr?.includes("/") ? termAddr.split("/")[0] : null);

    return { allTerms, allAgents, allPanes, allSpaces, termAddr, term, agent, pane, space, machine };
  }

  buildLiveMap(ctx) {
    const { allTerms, allAgents, allPanes, allSpaces } = ctx;
    const agentByAddr = new Map(allAgents.map(a => [a.address, a]));
    const paneByTerm = new Map(allPanes.filter(p => p.terminal).map(p => [p.terminal, p]));
    const spaceByTab = new Map();
    const tabById = new Map();
    for (const s of allSpaces) {
      for (const tb of s.tabs ?? []) {
        spaceByTab.set(tb.id, s);
        tabById.set(tb.id, tb);
      }
    }

    const liveBySid = new Map();
    const curFocus = focused();
    for (const term of allTerms) {
      if (term.state !== "live") continue;
      const tMachine = term.address.includes("/") ? term.address.split("/")[0] : null;
      if (tMachine !== (ctx.machine ?? null)) continue;
      const agent = agentByAddr.get(term.address) ?? null;
      const pane = paneByTerm.get(term.address) ?? null;
      if (appKeyFor(agent, pane, term) !== "antigravity") continue;

      const probed = this.liveSidByAddr[term.address] || "";
      const labelApp = normalizeAppTag(term.labels?.["herdr.session_app"]);
      const labelSid = (!labelApp || labelApp === "antigravity") ? (term.labels?.["herdr.session_id"]?.trim() || "") : "";
      const argvSid = sessionIdFromArgv(term.foreground?.argv) || sessionIdFromArgv(term.argv);
      const sid = probed || labelSid || argvSid;
      if (!sid) continue;

      const tab = pane?.tab ? tabById.get(pane.tab) : null;
      const space = (agent?.space ? allSpaces.find(s => s.id === agent.space) : null)
        ?? (pane?.tab ? spaceByTab.get(pane.tab) : null)
        ?? null;
      const manualTitle = pane?.name?.trim() || agent?.pane_name?.trim() || (tab?.named && tab.name !== "Antigravity" ? tab.name : "");
      const sessionTitle = term.labels?.["herdr.session_title"]?.trim() || term.report?.title?.trim() || "";
      const isCurrent = Boolean(
        curFocus && (
          (pane?.pane && curFocus.pane === pane.pane)
          || (curFocus.terminal && curFocus.terminal === term.address)
          || (!pane?.pane && !curFocus.pane && !curFocus.terminal
            && curFocus.tab === (pane?.tab ?? agent?.tab) && (!space?.id || curFocus.space === space.id))
        ),
      );

      const previous = liveBySid.get(sid);
      if (previous && term.address !== ctx.termAddr) {
        if (previous.address === ctx.termAddr || previous.focused || !isCurrent) continue;
      }

      liveBySid.set(sid, {
        sid,
        address: term.address,
        pane: pane?.pane ?? agent?.pane ?? null,
        tab: pane?.tab ?? agent?.tab ?? null,
        spaceId: space?.id ?? null,
        spaceName: space?.name ?? agent?.space_name ?? "",
        machine: space?.machine ?? tMachine,
        cwd: term.foreground?.cwd || pane?.cwd || term.cwd || "",
        status: agent?.status ?? pane?.status ?? term.status ?? "idle",
        title: manualTitle || sessionTitle || "",
        focused: isCurrent,
        term,
      });
    }
    return liveBySid;
  }

  load(cx, opts = {}) {
    const seq = ++this.loadSeq;
    const ctx = this.resolveContext();
    const { term, machine } = ctx;
    const compactEdges = {};
    for (const [childId, edge] of Object.entries(readForkStore().edges)) {
      if ((edge?.machine ?? null) !== (machine ?? null)) continue;
      if (typeof edge?.parentId === "string" && edge.parentId) compactEdges[childId] = edge.parentId;
    }

    const knownSidRaw = opts.knownSid || this.selectedSid || this.targetSid || this.target.knownSid || this.target.rootSid || "";
    const knownSid = SAFE_SID.test(knownSidRaw) ? knownSidRaw : "";
    const argvSidRaw = sessionIdFromArgv(term?.foreground?.argv) || sessionIdFromArgv(term?.argv);
    const argvSid = SAFE_SID.test(argvSidRaw) ? argvSidRaw : "";
    const labelSidRaw = term?.labels?.["herdr.session_id"]?.trim() || "";
    const labelSid = SAFE_SID.test(labelSidRaw) ? labelSidRaw : "";
    const labelApp = normalizeAppTag(term?.labels?.["herdr.session_app"]);
    const fgPidRaw = term?.foreground?.pid ? String(term.foreground.pid) : "";
    const fgPid = SAFE_PID.test(fgPidRaw) ? fgPidRaw : "";

    const livePids = [];
    const agentByAddr = new Map(ctx.allAgents.map(a => [a.address, a]));
    const paneByTerm = new Map(ctx.allPanes.filter(p => p.terminal).map(p => [p.terminal, p]));
    for (const t of ctx.allTerms) {
      if (t.state !== "live") continue;
      const tMachine = t.address.includes("/") ? t.address.split("/")[0] : null;
      if ((tMachine ?? null) !== (machine ?? null)) continue;
      if (appKeyFor(agentByAddr.get(t.address), paneByTerm.get(t.address), t) !== "antigravity") continue;
      const p = t.foreground?.pid ? String(t.foreground.pid) : "";
      if (SAFE_PID.test(p)) livePids.push([t.address, Number(p)]);
    }

    if (!opts.silent) {
      this.loadState = "loading";
      this.loadError = "";
      cx.notify();
    }

    cx.spawn(async cx => {
      try {
        const res = await exec(
          "sh",
          [
            "-c",
            TREE_PROBE_SCRIPT,
            "_",
            knownSid,
            argvSid,
            labelSid,
            labelApp,
            fgPid,
            JSON.stringify(compactEdges),
            JSON.stringify(livePids),
          ],
          { on: machine, timeout: 10000 },
        );
        if (seq !== this.loadSeq) return;
        if (res.code !== 0) {
          this.loadState = "error";
          this.loadError = (res.stderr || `exit ${res.code}`).trim().slice(0, 200);
          cx.notify();
          return;
        }
        let payload = null;
        let errText = "";
        for (const line of (res.stdout || "").split(/\r?\n/)) {
          if (line.startsWith("JSON\t")) {
            payload = JSON.parse(line.slice(5));
            break;
          }
          if (line.startsWith("ERR\t")) {
            errText = line.split("\t").slice(2).join(" ");
            break;
          }
        }
        if (errText) {
          this.loadState = "error";
          this.loadError = errText;
          cx.notify();
          return;
        }
        if (!payload?.ok) {
          this.loadState = "error";
          this.loadError = payload?.error || "Could not load conversation tree.";
          cx.notify();
          return;
        }
        this.targetHome = payload.home || "";
        this.rootSid = payload.rootSid || "";
        this.targetSid = payload.targetSid || "";
        this.diskNodes = payload.nodes || {};
        this.liveSidByAddr = payload.liveSidByAddr || {};
        if (opts.selectSid && this.diskNodes[opts.selectSid]) {
          this.selectedSid = opts.selectSid;
          this.selectedTurnKey = null;
          this.selectedPiKey = null;
        } else if (!this.selectedSid || !this.diskNodes[this.selectedSid]) {
          this.selectedSid = this.targetSid || this.rootSid;
        }
        this.loadState = "done";
      } catch (e) {
        if (seq !== this.loadSeq) return;
        this.loadState = "error";
        this.loadError = String(e?.message ?? e).slice(0, 200);
      }
      cx.notify();
    });
  }

  copySid(sid, cx) {
    if (!sid) return;
    cx.write_to_clipboard(sid);
    const seq = ++this.copiedSeq;
    this.copiedSid = true;
    cx.notify();
    cx.timer.after(1400, cx => {
      if (this.copiedSeq !== seq) return;
      this.copiedSid = false;
      cx.notify();
    });
  }

  bestLaunchSpec(node, model) {
    if (node?.live?.term) return extractAgyLaunchSpec(node.live.term);
    if (Array.isArray(node?.edge?.launchFlags) || Array.isArray(node?.edge?.launchPrefix)) {
      return {
        prefix: node.edge.launchPrefix?.length ? node.edge.launchPrefix : ["agy"],
        flags: node.edge.launchFlags ?? [],
      };
    }
    for (const { node: other } of model?.rows ?? []) {
      if (other.live?.term) return extractAgyLaunchSpec(other.live.term);
    }
    for (const { node: other } of model?.rows ?? []) {
      if (other.edge?.launchFlags?.length) {
        return {
          prefix: other.edge.launchPrefix?.length ? other.edge.launchPrefix : ["agy"],
          flags: other.edge.launchFlags,
        };
      }
    }
    return { prefix: ["agy"], flags: [] };
  }

  focusBranch(node) {
    if (!node?.live) return;
    const allSpaces = spaces();
    const activeSpace = allSpaces.find(s => s.active);
    if (node.live.spaceId && activeSpace?.id !== node.live.spaceId) {
      run("space.select", { id: node.live.spaceId });
    }
    if (node.live.tab) {
      run("tab.select", { id: node.live.tab });
    }
    if (node.live.pane) run("pane.focus", { pane: node.live.pane });
    else if (node.live.address) run("agent.focus", { terminal: node.live.address });
    this.closeSelf();
  }

  resumeBranch(node, model) {
    if (!node) return;
    if (node.live) {
      this.focusBranch(node);
      return;
    }
    if (!node.dbExists) {
      notify({
        title: "Cannot resume branch",
        body: `Conversation DB for ${node.shortSid} is no longer on disk.`,
        level: "error",
        timeout: 4500,
      });
      return;
    }
    const ctx = this.resolveContext();
    const spaceId = node.spaceId || ctx.space?.id || null;
    const cwd = node.cwd || ctx.space?.folder || "";
    const launchSpec = this.bestLaunchSpec(node, model);
    launchAgyConversation({ sessionId: node.sid, spaceId, cwd, launchSpec });
    this.closeSelf();
  }

  forkBranch({ sourceNode, parentNodeForTree, messageId = "", turnLabel = "" }, model, cx) {
    if (this.forking || !sourceNode) return;
    if (!sourceNode.dbExists) {
      notify({
        title: "Cannot fork",
        body: `Conversation DB for ${sourceNode.shortSid} is no longer on disk.`,
        level: "error",
        timeout: 4500,
      });
      return;
    }
    const ctx = this.resolveContext();
    const spaceId = sourceNode.spaceId || ctx.space?.id || null;
    const cwd = sourceNode.cwd || ctx.space?.folder || "";
    const machine = sourceNode.machine ?? ctx.machine ?? null;
    const launchSpec = this.bestLaunchSpec(sourceNode, model);
    const agyBin = sourceNode.live?.term ? agyBinaryFromTerm(sourceNode.live.term) : (launchSpec.prefix[launchSpec.prefix.length - 1] || "agy");
    const treeParent = parentNodeForTree ?? sourceNode;

    this.forking = {
      label: turnLabel ? `Forking from ${turnLabel}…` : `Forking ${sourceNode.title}…`,
    };
    cx.notify();

    cx.spawn(async cx => {
      try {
        const result = await runAgyFork({
          agyBin,
          argvSid: sourceNode.sid,
          labelSid: sourceNode.sid,
          labelApp: "antigravity",
          fgPid: "",
          cwd,
          machine,
          forkMessageId: messageId,
        });

        recordForkEdge({
          parentId: treeParent.sid,
          childId: result.childSid,
          harness: "antigravity",
          cwd,
          machine,
          space: spaceId,
          sourceTitle: treeParent.title || "",
          forkMessageId: result.forkMessageId,
          launchPrefix: launchSpec.prefix,
          launchFlags: launchSpec.flags,
        });

        launchAgyConversation({
          sessionId: result.childSid,
          spaceId,
          cwd,
          launchSpec,
        });

        this.forking = null;
        this.load(cx, { silent: true, knownSid: this.rootSid || treeParent.sid, selectSid: result.childSid });
      } catch (e) {
        this.forking = null;
        cx.notify();
        notify({
          title: "Fork failed",
          body: String(e?.message ?? e).slice(0, 240),
          level: "error",
          timeout: 6000,
        });
      }
    });
  }

  actionBtn(t, id, label, primary, disabled, onClick, iconName = null) {
    const stop = (_e, cx) => cx.stop_propagation();
    return h_flex().id(id).h(26).px(10).gap(5).flex_none().items_center().justify_center().rounded(7)
      .text_size(11.5).font_medium()
      .when(disabled, el => el.opacity(0.45).bg(t.surface).border_1().border_color(t.border).text_color(t.dim))
      .when(!disabled && primary, el => el.bg(t.solid).text_color(t.solid_foreground).cursor_pointer().hover(s => s.opacity(0.88)))
      .when(!disabled && !primary, el => el.bg(t.surface).border_1().border_color(t.border).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover)))
      .on_mouse_down("left", stop)
      .when(!disabled, el => el.on_click(onClick))
      .when(Boolean(iconName), el => el.child(svg(`mods/workspace-chrome/${iconName}.svg`).size(12).flex_none()))
      .child(label);
  }

  renderHeader(t, model) {
    const stop = (_e, cx) => { cx.stop_propagation(); this.focus.focus(); };
    const total = model.rows.length;
    const summaryBits = [];
    if (total > 0) {
      if (model.liveCount > 0) summaryBits.push(`${model.liveCount} live`);
      if (model.closedCount > 0) summaryBits.push(`${model.closedCount} closed`);
    }
    const segBtn = (id, label, targetView, tip) => {
      const active = this.view === targetView;
      return h_flex().id(`tree-view-${id}`).h(24).px(9).items_center().justify_center().rounded(6)
        .text_size(11.5).cursor_pointer().tooltip(tip)
        .when(active, el => el.bg(t.selected).font_medium().text_color(t.foreground))
        .when(!active, el => el.text_color(t.muted).hover(s => s.text_color(t.foreground)))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          if (this.view === targetView) return;
          this.view = targetView;
          cx.notify();
        })
        .child(label);
    };

    return h_flex().id("fork-tree-header").h(46).px(16).gap(10).flex_none().items_center()
      .border_b(1).border_color(t.border).bg(t.popover)
      .on_mouse_down("left", () => this.focus.focus())
      .child(svg("mods/workspace-chrome/branch.svg").size(16).flex_none().text_color(t.accent))
      .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Fork Tree"))
      .when(summaryBits.length > 0, el => el.child(
        div().text_size(12).text_color(t.dim).child(summaryBits.join(" · ")),
      ))
      .child(div().flex_1())
      .child(h_flex().p(2).gap(2).rounded(8).bg(t.surface).border_1().border_color(t.border).flex_none()
        .child(segBtn("pi", "Pi Tree", "pi", "Unified conversation DAG tree (all branches & turns in one tree)"))
        .child(segBtn("split", "Split", "split", "Two-pane branch list + selected branch timeline")))
      .child(h_flex().id("tree-refresh").h(26).px(9).items_center().justify_center().rounded(7)
        .border_1().border_color(t.border).bg(t.surface).text_size(11.5).text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .tooltip("Reload conversation turns from disk")
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => this.load(cx))
        .child(this.loadState === "loading" ? "Loading…" : "Refresh"))
      .child(h_flex().id("tree-close").size(26).flex_none().items_center().justify_center().rounded(7)
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .tooltip("Close (Esc)")
        .on_mouse_down("left", stop)
        .on_click(() => this.closeSelf())
        .child(svg("mods/workspace-chrome/x.svg").size(14).flex_none()));
  }

  renderPiTreeView(t, mono, model) {
    const stopOnly = (_e, cx) => cx.stop_propagation();
    const stop = (_e, cx) => { cx.stop_propagation(); this.focus.focus(); };
    const isBusy = Boolean(this.forking);
    const piData = buildUnifiedPiTree(model, {
      filterMode: this.piFilter,
      query: this.searchQuery,
      expandedSpans: this.expandedSpans,
    });
    const activeSid = this.selectedSid || this.targetSid || this.rootSid;
    const defaultRow = piData.rows.find(r => r.kind === "node" && r.node.branch.sid === activeSid && r.node.isBranchTip)
      ?? piData.rows.find(r => r.kind === "node")
      ?? null;
    const activePiKey = this.selectedPiKey && piData.rows.some(r => r.kind === "node" && r.node.key === this.selectedPiKey)
      ? this.selectedPiKey
      : (defaultRow?.node?.key ?? null);
    const selectedRow = piData.rows.find(r => r.kind === "node" && r.node.key === activePiKey) ?? null;
    const selectedNode = selectedRow?.node ?? null;

    const filterPill = (id, label, tip) => {
      const active = this.piFilter === id;
      return h_flex().id(`pi-filter-${id}`).h(24).px(8).items_center().justify_center().rounded(6)
        .text_size(11.5).cursor_pointer().tooltip(tip)
        .when(active, el => el.bg(t.selected).font_medium().text_color(t.foreground))
        .when(!active, el => el.text_color(t.muted).hover(s => s.text_color(t.foreground)))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          this.piFilter = id;
          if (id === "branches") this.expandedSpans.clear();
          cx.notify();
        })
        .child(label);
    };

    const rowH = 54;
    const listChildren = [];
    if (!piData.rows.length) {
      listChildren.push(
        v_flex().p(20).gap(6).items_center().justify_center().text_size(12.5).text_color(t.muted)
          .child(this.searchQuery ? `No turns matching "${this.searchQuery}"` : "No turns to display for this filter."),
      );
    } else {
      for (const row of piData.rows) {
        if (row.kind === "collapsed-span") {
          const spanH = 28;
          listChildren.push(
            h_flex().id(`pi-${row.key}`).h(spanH).px(12).gap(0).items_center().flex_none().cursor_pointer()
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.expandedSpans.add(row.key);
                cx.notify();
              })
              .children(piTreeRail(row.leadCols, "", spanH, false, t))
              .child(h_flex().w(18).h(spanH).flex_none().items_center().justify_center()
                .child(div().w(1.5).h(spanH).bg(t.border)))
              .child(h_flex().ml(4).px(8).h(20).items_center().rounded_full()
                .bg(t.surface).border_1().border_color(t.border)
                .text_size(10.5).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
                .child(`··· ${row.count} turns hidden (T${row.firstTurn}–T${row.lastTurn}) · click to expand`)),
          );
          continue;
        }

        const { node, leadCols, forkGlyph, hasSpineUp, hasSpineDown } = row;
        const isSelected = node.key === activePiKey;
        const branch = node.branch;
        const isCurrentTarget = Boolean(branch.live?.focused) && node.isBranchTip;
        const timeStr = formatIsoTime(node.createdAt);
        const dotColor = node.kind === "branch-head"
          ? t.accent
          : (node.forkable ? (isSelected || isCurrentTarget ? t.accent : (node.isBranchTip && branch.live ? t.done : t.muted)) : t.working);

        listChildren.push(
          h_flex().id(`pi-row-${node.key}`).h(rowH).px(12).gap(0).items_center().flex_none()
            .rounded(8).cursor_pointer()
            .when(isSelected, el => el.bg(t.selected))
            .when(!isSelected, el => el.hover(s => s.bg(t.hover)))
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2 && node.isBranchTip && branch.live) {
                this.focusBranch(branch);
                return;
              }
              this.focus.focus();
              this.selectedPiKey = node.key;
              this.selectedSid = branch.sid;
              cx.notify();
            })
            .children(piTreeRail(leadCols, forkGlyph, rowH, node.isBranchStart, t))
            .child(div().relative().w(18).h(rowH).flex_none()
              .when(hasSpineDown, el => el.child(
                div().absolute().left(8).top(Math.round(rowH / 2) + 4).bottom(0).w(1.5).bg(t.border),
              ))
              .when(hasSpineUp, el => el.child(
                div().absolute().left(8).top(0).h(Math.round(rowH / 2) - 4).w(1.5).bg(t.border),
              ))
              .child(h_flex().absolute().left(0).top(0).size_full().items_center().justify_center()
                .when(node.isBranchStart, el => el.child(
                  svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(branch.live ? t.accent : t.dim),
                ))
                .when(!node.isBranchStart, el => el.child(
                  div().size(node.isBranchTip ? 8 : 6).rounded_full().bg(dotColor),
                ))))
            .child(v_flex().flex_1().min_w(0).pl(6).gap(2)
              .child(h_flex().h(20).gap(6).items_center()
                .child(div().flex_none().font_family(mono).text_size(10.5).font_semibold()
                  .text_color(node.isBranchTip ? t.foreground : t.muted)
                  .child(node.kind === "branch-head" ? "HEAD" : `T${node.displayIndex}`))
                .when(Boolean(timeStr), el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(timeStr)))
                .child(div().flex_1().min_w(0).truncate().text_size(12.5)
                  .when(node.isBranchTip, el => el.font_medium().text_color(t.foreground))
                  .when(!node.isBranchTip, el => el.text_color(t.foreground))
                  .child(node.userPreview))
                .when(node.toolCount > 0, el => el.child(
                  div().flex_none().px(5).py(1).rounded(4).bg(t.surface).border_1().border_color(t.border)
                    .text_size(10).text_color(t.dim).child(`${node.toolCount}t`),
                ))
                .when(node.compacted, el => el.child(
                  div().flex_none().px(5).py(1).rounded(4).bg(t.working + "22")
                    .text_size(10).text_color(t.working).child("compacted"),
                ))
                .when(node.isBranchTip, el => el.child(
                  h_flex().gap(5).flex_none().items_center().h(20).px(7).rounded_full()
                    .bg(branch.live ? t.surface : t.chrome)
                    .border_1().border_color(isCurrentTarget ? t.accent + "88" : t.border)
                    .child(statusBadge(t, branch.status, true))
                    .child(div().font_family(mono).text_size(10.5)
                      .text_color(branch.live ? t.foreground : t.dim)
                      .child(branch.live ? branch.live.address : branch.shortSid)),
                )))
              .child(h_flex().h(18).gap(8).items_center()
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
                  .child(node.replyPreview || (node.forkable ? "" : "In progress…")))
                .when(Boolean(node.messageId), el => el.child(
                  div().flex_none().font_family(mono).text_size(10.5).text_color(t.dim).child(node.messageId),
                )))),
        );
      }
    }

    const canForkSelected = Boolean(selectedNode?.forkable) && !isBusy;

    return v_flex().id("fork-tree-pi-view").flex_1().min_h(0).w_full().bg(t.popover)
      .on_mouse_down("left", stop)
      .child(h_flex().h(42).px(14).gap(8).flex_none().items_center().border_b(1).border_color(t.border).bg(t.chrome)
        .child(h_flex().flex_1().min_w(0).h(28).px(8).gap(6).items_center().rounded(7)
          .bg(t.surface).border_1().border_color(this.searchFocused ? t.accent : t.border)
          .on_mouse_down("left", stopOnly)
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().min_w(0).h(24).text_size(12).text_color(t.foreground))
          .when(Boolean(this.searchQuery), el => el.child(
            h_flex().id("pi-search-clear").size(18).flex_none().items_center().justify_center().rounded(4)
              .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.searchQuery = "";
                this.searchInput.set_value("");
                cx.notify();
              })
              .child(svg("mods/workspace-chrome/x.svg").size(10).flex_none()),
          )))
        .child(h_flex().p(2).gap(2).rounded(7).bg(t.surface).border_1().border_color(t.border).flex_none()
          .child(filterPill("all", "All", "Show every turn across all branches"))
          .child(filterPill("branches", "Key points", "Collapse long linear chains; focus on fork points & branch tips"))
          .child(filterPill("live", "Live", "Show only paths leading to currently running terminals"))))
      .child(v_flex().id("fork-tree-pi-scroll").flex_1().min_h(0).py(6).gap(1)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.piScroll)
        .children(listChildren))
      .child(h_flex().h(44).px(16).gap(8).flex_none().items_center().justify_between()
        .border_t(1).border_color(t.border).bg(t.chrome)
        .when(isBusy, el => el.child(
          h_flex().gap(8).items_center().text_size(12).text_color(t.working)
            .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
            .child(this.forking.label),
        ))
        .when(!isBusy, el => el.child(
          div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
            .child(selectedNode
              ? `${selectedNode.kind === "branch-head" ? "Branch" : `Turn ${selectedNode.displayIndex}`}${selectedNode.messageId ? ` (${selectedNode.messageId})` : ""} · ${selectedNode.branch.live ? selectedNode.branch.live.address : selectedNode.branch.shortSid}${selectedNode.branch.cwd ? ` · ${tildePath(selectedNode.branch.cwd, this.targetHome)}` : ""}`
              : `${piData.totalNodes} ${piData.totalNodes === 1 ? "node" : "nodes"} across ${model.rows.length} ${model.rows.length === 1 ? "branch" : "branches"} · Double-click live tips to jump`),
        ))
        .when(!isBusy && Boolean(selectedNode), el => el.child(
          h_flex().gap(6).flex_none().items_center()
            .when(Boolean(selectedNode.branch.live) && !selectedNode.branch.live.focused, btnEl => btnEl.child(
              this.actionBtn(t, "pi-footer-focus", "Go to tab", false, false, () => this.focusBranch(selectedNode.branch)),
            ))
            .when(Boolean(selectedNode.branch.live?.focused), btnEl => btnEl.child(
              h_flex().h(26).px(8).flex_none().items_center().rounded(7).bg(t.surface).border_1().border_color(t.border)
                .text_size(11).text_color(t.dim).child("Current tab"),
            ))
            .when(!selectedNode.branch.live && selectedNode.branch.dbExists, btnEl => btnEl.child(
              this.actionBtn(t, "pi-footer-resume", "Resume", false, false, () => this.resumeBranch(selectedNode.branch, model)),
            ))
            .when(canForkSelected, btnEl => btnEl.child(
              this.actionBtn(
                t,
                "pi-footer-fork",
                selectedNode.messageId ? `Fork from T${selectedNode.displayIndex}` : "Fork branch",
                true,
                false,
                (_e, clickCx) => this.forkBranch(
                  {
                    sourceNode: selectedNode.branch,
                    parentNodeForTree: selectedNode.branch,
                    messageId: selectedNode.messageId || "",
                    turnLabel: selectedNode.messageId ? `Turn ${selectedNode.displayIndex} (${selectedNode.messageId})` : selectedNode.branch.title,
                  },
                  model,
                  clickCx,
                ),
                "git-branch",
              ),
            )),
        )));
  }

  renderBranchPane(t, model) {
    const rowH = 52;
    return v_flex().id("fork-tree-branches").w(276).flex_none().h_full().min_h(0)
      .border_r(1).border_color(t.border).bg(t.chrome)
      .child(h_flex().h(34).px(12).flex_none().items_center().justify_between()
        .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("Branches"))
        .when(model.rows.length > 0, el => el.child(div().text_size(11).text_color(t.dim).child(String(model.rows.length)))))
      .child(v_flex().id("fork-tree-branch-scroll").flex_1().min_h(0).px(6).pb(10).gap(2)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.branchScroll)
        .children(model.rows.map(({ node, lines, depth }) => {
          const selected = node.sid === this.selectedSid;
          const ownCount = node.ownTurns.length;
          const metaParts = [
            node.live ? node.live.address : (node.dbExists ? "closed" : "deleted"),
            depth === 0
              ? (ownCount ? `${ownCount} ${ownCount === 1 ? "turn" : "turns"}` : "0 turns")
              : (ownCount ? `+${ownCount} ${ownCount === 1 ? "turn" : "turns"}` : "at fork point"),
            node.forkedAt ? formatAge(node.forkedAt) : "",
          ].filter(Boolean);
          const clampLines = lines.length > 3 ? lines.slice(lines.length - 3) : lines;

          return h_flex().id(`tree-branch-${node.sid}`).h(rowH).pl(6).pr(8).gap(4).rounded(8).items_center().flex_none()
            .cursor_pointer()
            .when(selected, el => el.bg(t.selected))
            .when(!selected, el => el.hover(s => s.bg(t.hover)))
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2 && node.live) {
                this.focusBranch(node);
                return;
              }
              this.focus.focus();
              this.selectedSid = node.sid;
              this.selectedTurnKey = null;
              cx.notify();
            })
            .when(clampLines.length > 0, el => el.children(branchConnectors(clampLines, rowH, t)))
            .child(v_flex().flex_1().min_w(0).gap(2).pl(2)
              .child(h_flex().h(20).gap(6).items_center()
                .when(depth > 0, el => el.child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none().text_color(node.live ? t.accent : t.dim)))
                .child(div().flex_1().min_w(0).truncate().text_size(12.5)
                  .when(Boolean(node.live), el => el.font_medium().text_color(t.foreground))
                  .when(!node.live, el => el.text_color(t.muted))
                  .child(node.title))
                .child(statusBadge(t, node.status, true)))
              .child(h_flex().h(16).gap(6).items_center().justify_between()
                .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(metaParts.join(" · ")))
                .when(Boolean(node.live?.focused), el => el.child(
                  div().flex_none().text_size(10).text_color(t.accent).child("current"),
                ))));
        })));
  }

  renderTimelinePane(t, mono, model) {
    const stop = (_e, cx) => { cx.stop_propagation(); this.focus.focus(); };
    const node = model.nodesBySid.get(this.selectedSid) ?? model.rows[0]?.node ?? null;
    if (!node) {
      return v_flex().flex_1().min_w(0).h_full().items_center().justify_center().text_size(12.5).text_color(t.dim)
        .child("No branch selected.");
    }

    const timeline = buildBranchTimeline(node.sid, model);
    const selectedTurn = timeline.items.find(x => x.kind === "turn" && x.key === this.selectedTurnKey) ?? null;
    const isBusy = Boolean(this.forking);
    const subtitleBits = [
      node.cwd ? tildePath(node.cwd, this.targetHome) : "",
      `${timeline.totalTurns} ${timeline.totalTurns === 1 ? "turn" : "turns"}`,
      timeline.latestModel ? formatModel(timeline.latestModel) : "",
    ].filter(Boolean);

    const renderBranchChip = (ch) => {
      const ownN = ch.ownTurns.length;
      const chipMeta = [
        ch.live ? ch.live.status : (ch.dbExists ? "closed" : "deleted"),
        ownN ? `+${ownN} ${ownN === 1 ? "turn" : "turns"}` : "new",
      ].join(" · ");
      return h_flex().id(`inline-branch-${ch.sid}`).mt(4).pl(10).pr(8).py(5).gap(6).rounded(6).items_center()
        .bg(t.accent + "14").border_1().border_color(t.accent + "38")
        .cursor_pointer().hover(s => s.bg(t.accent + "24"))
        .tooltip(`Jump to child branch ${ch.title} (${ch.shortSid})`)
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          this.selectedSid = ch.sid;
          this.selectedTurnKey = null;
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/git-branch.svg").size(12).flex_none().text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(ch.title))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(chipMeta))
        .child(statusBadge(t, ch.status, true));
    };

    const bodyChildren = [];
    if (node.disk?.transcriptError) {
      bodyChildren.push(div().px(12).py(8).text_size(12).text_color(t.blocked)
        .child(`Cannot read transcript: ${node.disk.transcriptError}`));
    } else if (!node.hasTranscript && timeline.items.length === 0) {
      bodyChildren.push(
        v_flex().p(16).gap(6).rounded(10).border_1().border_color(t.border).bg(t.surface)
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("Turn history unavailable on disk"))
          .child(div().text_size(12).text_color(t.muted)
            .child("This session has no local transcript.jsonl file (older session or 0 completed turns). You can still Fork from latest or Resume above.")),
      );
    } else if (timeline.items.length === 0) {
      bodyChildren.push(
        v_flex().p(16).gap(6).rounded(10).border_1().border_color(t.border).bg(t.surface)
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("No turns recorded yet"))
          .child(div().text_size(12).text_color(t.muted).child("Send a message in this conversation, then click Refresh to inspect its turns.")),
      );
    }
    if (timeline.items.length) {
      for (const item of timeline.items) {
        if (item.kind === "divider") {
          bodyChildren.push(
            h_flex().id(item.key).py(4).gap(8).items_center().flex_none()
              .child(div().flex_1().h(1).bg(t.accent + "44"))
              .child(h_flex().gap(5).items_center().px(8).py(2).rounded_full().bg(t.accent + "16")
                .text_size(11).font_medium().text_color(t.accent)
                .cursor_pointer().hover(s => s.bg(t.accent + "28"))
                .tooltip("Jump to parent branch")
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  this.selectedSid = item.parentSid;
                  this.selectedTurnKey = null;
                  cx.notify();
                })
                .child(svg("mods/workspace-chrome/git-branch.svg").size(11).flex_none())
                .child(item.text))
              .child(div().flex_1().h(1).bg(t.accent + "44")),
          );
          continue;
        }
        if (item.kind === "orphan-branches") {
          bodyChildren.push(
            v_flex().id(item.key).gap(4).children(item.branches.map(renderBranchChip)),
          );
          continue;
        }

        const isSelected = item.key === this.selectedTurnKey;
        const timeStr = formatIsoTime(item.createdAt);

        bodyChildren.push(
          v_flex().id(`turn-${item.key}`).flex_none()
            .child(v_flex().px(12).py(10).gap(5).rounded(9).border_1()
              .when(isSelected, el => el.border_color(t.accent).bg(t.selected))
              .when(!isSelected && !item.inherited, el => el.border_color(t.border).bg(t.surface).hover(s => s.bg(t.hover)))
              .when(!isSelected && item.inherited, el => el.border_color(t.border).bg(t.chrome).opacity(0.84).hover(s => s.opacity(1).bg(t.hover)))
              .cursor_pointer()
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => {
                this.selectedTurnKey = isSelected ? null : item.key;
                cx.notify();
              })
              .child(h_flex().h(20).gap(7).items_center()
                .child(div().size(7).rounded_full().flex_none()
                  .bg(item.forkable ? (isSelected ? t.accent : (item.inherited ? t.dim : t.done)) : t.working))
                .child(div().text_size(11.5).font_semibold()
                  .text_color(isSelected ? t.foreground : (item.inherited ? t.muted : t.foreground))
                  .child(`Turn ${item.displayIndex}`))
                .when(Boolean(timeStr), el => el.child(div().text_size(11).text_color(t.dim).child(timeStr)))
                .when(item.inherited, el => el.child(
                  div().px(5).py(1).rounded(4).bg(t.surface).text_size(10).text_color(t.dim).child("inherited"),
                ))
                .when(item.toolCount > 0, el => el.child(
                  div().px(5).py(1).rounded(4).bg(t.popover).border_1().border_color(t.border)
                    .text_size(10).text_color(t.muted).child(`${item.toolCount} ${item.toolCount === 1 ? "tool" : "tools"}`),
                ))
                .when(item.compacted, el => el.child(
                  div().px(5).py(1).rounded(4).bg(t.working + "22").text_size(10).text_color(t.working).child("compacted"),
                ))
                .child(div().flex_1())
                .when(Boolean(item.messageId), el => el.child(
                  div().font_family(mono).text_size(10.5).text_color(t.dim).child(item.messageId),
                ))
                .when(!item.forkable, el => el.child(
                  h_flex().gap(4).items_center().text_size(10.5).text_color(t.working)
                    .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900))
                    .child("In progress"),
                )))
              .child(h_flex().gap(6).items_start()
                .child(div().font_family(mono).text_size(11.5).font_semibold().text_color(t.accent).flex_none().child(">"))
                .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(item.userPreview)))
              .when(Boolean(item.replyPreview), el => el.child(
                div().pl(14).min_w(0).truncate().text_size(11.5).text_color(t.muted).child(item.replyPreview),
              )))
            .when(item.childBranches.length > 0, el => el.child(
              v_flex().pl(16).gap(3).children(item.childBranches.map(renderBranchChip)),
            )),
        );
      }
    }

    const canForkSelected = Boolean(selectedTurn?.forkable) && !isBusy;

    return v_flex().id("fork-tree-timeline").flex_1().min_w(0).h_full().min_h(0).bg(t.popover)
      .child(h_flex().px(16).py(11).gap(10).flex_none().items_center().border_b(1).border_color(t.border)
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(8).items_center()
            .child(div().min_w(0).truncate().text_size(13.5).font_semibold().text_color(t.foreground).child(node.title))
            .child(statusBadge(t, node.status, false)))
          .child(h_flex().gap(8).items_center().text_size(11.5).text_color(t.muted)
            .child(h_flex().id("tree-copy-sid").gap(4).items_center().cursor_pointer().rounded(4).px(4).py(1)
              .bg(t.surface).hover(s => s.bg(t.hover)).tooltip(`Click to copy Session ID: ${node.sid}`)
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.copySid(node.sid, cx))
              .child(div().font_family(mono).text_size(11).text_color(this.copiedSid ? t.done : t.muted)
                .child(this.copiedSid ? "Copied" : node.shortSid)))
            .when(subtitleBits.length > 0, el => el.child(
              div().flex_1().min_w(0).truncate().child(subtitleBits.join(" · ")),
            ))))
        .child(h_flex().gap(6).flex_none().items_center()
          .when(Boolean(node.live) && !node.live.focused, el => el.child(
            this.actionBtn(t, "tree-focus-btn", "Go to tab", false, false, () => this.focusBranch(node)),
          ))
          .when(Boolean(node.live?.focused), el => el.child(
            h_flex().h(26).px(8).flex_none().items_center().rounded(7).bg(t.surface).border_1().border_color(t.border)
              .text_size(11).text_color(t.dim).child("Current tab"),
          ))
          .when(!node.live, el => el.child(
            this.actionBtn(t, "tree-resume-btn", "Resume", true, !node.dbExists, () => this.resumeBranch(node, model)),
          ))
          .child(this.actionBtn(
            t,
            "tree-fork-latest-btn",
            "Fork latest",
            false,
            isBusy || !node.dbExists,
            (_e, clickCx) => this.forkBranch({ sourceNode: node, parentNodeForTree: node }, model, clickCx),
            "git-branch",
          ))))
      .child(v_flex().id("fork-tree-turn-scroll").flex_1().min_h(0).px(16).py(12).gap(8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.turnScroll)
        .children(bodyChildren))
      .child(h_flex().h(44).px(16).gap(10).flex_none().items_center().justify_between()
        .border_t(1).border_color(t.border).bg(t.chrome)
        .when(isBusy, el => el.child(
          h_flex().gap(8).items_center().text_size(12).text_color(t.working)
            .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
            .child(this.forking.label),
        ))
        .when(!isBusy, el => el.child(
          div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
            .child(selectedTurn?.forkable
              ? `Selected Turn ${selectedTurn.displayIndex} (${selectedTurn.messageId}) · Creates a new branch keeping history up to here`
              : "Click any completed turn to fork from an earlier point, or click a branch to switch"),
        ))
        .when(canForkSelected, el => el.child(
          this.actionBtn(
            t,
            "tree-footer-fork",
            `Fork from Turn ${selectedTurn.displayIndex}`,
            true,
            false,
            (_e, clickCx) => {
              const ownerNode = model.nodesBySid.get(selectedTurn.ownerSid);
              const sourceNode = ownerNode?.dbExists ? ownerNode : node;
              const treeParent = ownerNode ?? node;
              this.forkBranch(
                {
                  sourceNode,
                  parentNodeForTree: treeParent,
                  messageId: selectedTurn.messageId,
                  turnLabel: `Turn ${selectedTurn.displayIndex} (${selectedTurn.messageId})`,
                },
                model,
                clickCx,
              );
            },
            "git-branch",
          ),
        )));
  }

  render(t) {
    const mono = settings()?.font_family ?? "JetBrains Mono";
    const ctx = this.resolveContext();
    const liveBySid = this.buildLiveMap(ctx);
    const store = readForkStore();
    const model = buildFamilyModel({
      rootSid: this.rootSid,
      targetSid: this.targetSid,
      storeEdges: store.edges,
      diskNodes: this.diskNodes,
      liveBySid,
    });

    let body;
    if (this.loadState === "loading" && !model.rows.length) {
      body = h_flex().flex_1().min_h(0).items_center().justify_center().gap(10).text_size(12.5).text_color(t.muted)
        .child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.working).spin(900))
        .child("Loading conversation tree…");
    } else if (this.loadState === "error" && !model.rows.length) {
      body = v_flex().flex_1().min_h(0).items_center().justify_center().gap(10).px(24)
        .child(div().text_size(13).font_medium().text_color(t.blocked).child("Unable to load Fork Tree"))
        .child(div().text_size(12).text_color(t.muted).child(this.loadError))
        .child(h_flex().id("tree-retry").h(28).px(12).items_center().rounded(7).bg(t.surface)
          .border_1().border_color(t.border).text_size(12).text_color(t.foreground).cursor_pointer()
          .hover(s => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.load(cx))
          .child("Retry"));
    } else if (this.view === "pi") {
      body = this.renderPiTreeView(t, mono, model);
    } else {
      body = h_flex().id("fork-tree-body").flex_1().min_h(0).w_full()
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.focus.focus(); })
        .child(this.renderBranchPane(t, model))
        .child(this.renderTimelinePane(t, mono, model));
    }

    return v_flex().id("fork-tree-window").track_focus(this.focus)
      .size_full().min_h(0).bg(t.popover).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.closeSelf();
          cx.stop_propagation();
        }
      })
      .child(this.renderHeader(t, model))
      .when(this.loadState === "error" && model.rows.length > 0, el => el.child(
        h_flex().h(34).px(14).gap(8).flex_none().items_center().bg(t.chrome)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.blocked)
            .tooltip(this.loadError).child(`Showing previous snapshot · Refresh failed: ${this.loadError}`))
          .child(this.actionBtn(t, "tree-retry", "Retry", false, false, (_e, cx) => this.load(cx))),
      ))
      .child(body);
  }
}
