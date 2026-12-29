import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, home, openOverlay, run, shared, setShared, setAgentOrder, window, layoutOptions } from "herdr";
import { appKeyFor, normalizeAppTag, sessionIdFromArgv } from "./details.js";
import { extractAgyLaunchSpec, launchAgyConversation, readForkStore } from "./fork.js";
import { DEFAULT_SIDEBAR_WIDTH, RAIL, railFlyoutAt } from "./sidebar.js";
import { openForkTree } from "./tree.js";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
export const urgency = status => rank[status] ?? 0;

function hexLuminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) return 0;
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function summarizeSpaceAgents(items) {
  const list = items ?? [];
  let top = null;
  let blockedCount = 0;
  for (const item of list) {
    if (urgency(item.state) > urgency(top)) top = item.state;
    if (item.state === "blocked") blockedCount++;
  }
  return { count: list.length, top, blockedCount };
}

export function railStatusBadge(t, status, { blockedCount = 1, ringBg = t.chrome } = {}) {
  if (!status || status === "idle") return null;
  if (status === "blocked") {
    const label = blockedCount > 1 ? String(blockedCount) : "!";
    const ink = hexLuminance(t.blocked) > 0.34 ? "#1b1b1b" : "#ffffff";
    return h_flex()
      .absolute().right(1).bottom(1)
      .min_w(RAIL.badgeSize).h(RAIL.badgeSize)
      .when(label.length > 1, el => el.px(2))
      .items_center().justify_center().rounded_full()
      .bg(t.blocked).border(1.5).border_color(ringBg)
      .text_size(RAIL.badgeFont).font_bold().text_color(ink)
      .child(label);
  }
  if (status === "working") {
    return h_flex()
      .absolute().right(1).bottom(1)
      .size(RAIL.spinSize + 1).items_center().justify_center().rounded_full()
      .bg(ringBg)
      .child(svg("mods/workspace-chrome/spinner.svg").size(RAIL.spinSize).text_color(t.working).spin(900));
  }
  if (status === "done") {
    return div()
      .absolute().right(1).bottom(1)
      .size(RAIL.dotSize).rounded_full()
      .bg(t.done).border(1.5).border_color(ringBg);
  }
  return null;
}

export function railCountBadge(t, count, ringBg = t.chrome) {
  if (count < 2) return null;
  return h_flex()
    .absolute().top(1).right(1)
    .min_w(RAIL.countH).h(RAIL.countH).px(2)
    .items_center().justify_center().rounded(3)
    .bg(ringBg === t.selected ? t.hover : t.selected)
    .border(1).border_color(ringBg)
    .text_size(RAIL.countFont).font_bold().text_color(t.muted)
    .child(String(count));
}

// Keep the same title rules as the shipped Agents list, enhanced with session title resolution.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
const WRAPPER_CMD = /^(?:proxychains4?|tsocks|torsocks|env|sudo|nohup|caffeinate|exec|time)\b/i;

function isCommandShellTitle(live, term) {
  if (!live) return false;
  if (WRAPPER_CMD.test(live)) return true;
  if (!/\s--?[a-z]/i.test(live)) return false;
  const first = live.split(/\s+/)[0].replace(/^.*\//, "").toLowerCase();
  const fgName = (term?.foreground?.name ?? "").toLowerCase();
  const fgArg0 = (term?.foreground?.argv?.[0] ?? "").replace(/^.*\//, "").toLowerCase();
  return first === fgName || first === fgArg0 || /^(?:agy|claude|codex|pi|opencode|aider|goose)$/.test(first);
}

function cachedSessionTitle(cache, addr, sid) {
  const entry = cache?.[addr];
  if (!entry) return "";
  if (typeof entry === "string") return sid ? "" : entry;
  if (sid && entry.sid && entry.sid !== sid) return "";
  return entry.title || "";
}

function syncSessionTitles(all, persist) {
  const raw = shared("agent.sessionTitles");
  const cache = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  const liveAddrs = new Set();
  let dirty = false;
  for (const term of all) {
    if (term.state !== "live") continue;
    liveAddrs.add(term.address);
    const sid = term.labels?.["herdr.session_id"]?.trim() || "";
    const fromLabel = term.labels?.["herdr.session_title"]?.trim() || "";
    const prev = cache[term.address];
    const prevTitle = typeof prev === "string" ? prev : prev?.title || "";
    const prevSid = typeof prev === "string" ? "" : prev?.sid || "";
    const title = fromLabel || (term.report?.state === "working" ? term.report.msg?.trim() : "");
    if (title) {
      if (prevTitle === title && prevSid === sid) continue;
      cache[term.address] = { title, sid };
    } else if (prev !== undefined && ((sid && prevSid && prevSid !== sid) || term.turn === 0)) {
      delete cache[term.address];
    } else {
      continue;
    }
    dirty = true;
  }
  for (const addr of Object.keys(cache)) {
    if (!liveAddrs.has(addr)) {
      delete cache[addr];
      dirty = true;
    }
  }
  if (dirty && persist) setShared("agent.sessionTitles", cache);
  return cache;
}

function labelsFor(list, all, sessionCache, allPanes = panes()) {
  const byAddr = new Map(all.map(t => [t.address, t]));
  const paneById = new Map();
  const paneCountByTab = new Map();
  for (const pane of allPanes) {
    paneById.set(pane.pane, pane);
    paneCountByTab.set(pane.tab, (paneCountByTab.get(pane.tab) ?? 0) + 1);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const pane = a.pane ? paneById.get(a.pane) : null;
    const addr = a.address;
    const term = byAddr.get(addr);
    const program = a.program?.name ?? pane?.program?.name;
    const manualPane = (a.pane_name ?? pane?.name)?.trim();
    const singlePane = (paneCountByTab.get(a.tab) ?? 1) === 1;
    const manualTab = singlePane && tab?.named && tab.name !== program ? tab.name : "";
    const sid = term?.labels?.["herdr.session_id"]?.trim() || "";
    const sessionTitle = term?.labels?.["herdr.session_title"]?.trim()
      || (term?.report?.state === "working" ? term.report?.msg?.trim() : "")
      || cachedSessionTitle(sessionCache, addr, sid)
      || "";
    const rawTitle = pane?.title ?? a.title;
    const live = clean(rawTitle);
    const path = /^[~/]|^[A-Za-z]:\\/.test((rawTitle ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live
      && live !== addr
      && live !== program
      && !path
      && !live.includes("@")
      && live.toLowerCase() !== (a.program?.key ?? pane?.program?.key)
      && !isCommandShellTitle(live, term);

    let label = "";
    if (manualPane) label = manualPane;
    else if (manualTab) label = manualTab;
    else if (sessionTitle) label = sessionTitle;
    else if (telling) label = live;
    else label = program || tab?.name || a.title || "";

    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key, tabName: tab?.name ?? "" });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) {
      entry.detail = entry.label;
    } else if (entry.detail && seen.get(entry.key) > 1 && /^\d+$/.test(entry.tabName)) {
      entry.detail = `${entry.detail} · ${entry.tabName}`;
    }
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function shortFolder(cwd) {
  if (!cwd) return "";
  const h = home();
  if (h && cwd === h) return "~";
  if (h && cwd.startsWith(h + "/")) return "~" + cwd.slice(h.length);
  return cwd;
}

function terminalProgramIcon(program, size, color) {
  const path = program?.icon || "icons/shell.svg";
  const tint = program?.icon ? Boolean(program.tint) : true;
  return tint
    ? svg(path).size(size).flex_none().text_color(color)
    : image(path).size(size).flex_none();
}

function terminalLabel(pane, tab, panesInTab) {
  const manualPane = pane.name?.trim();
  if (manualPane) return manualPane;
  if (panesInTab === 1 && tab?.named && tab.name?.trim()) return tab.name.trim();
  const progName = pane.program?.name?.trim() || "";
  if (pane.program?.shell && progName) return progName;
  if (pane.program?.key && pane.program.key !== "program" && progName) return progName;
  const rawTitle = pane.title?.trim() || "";
  const liveTitle = rawTitle && rawTitle !== pane.terminal && !/^t\d+$/.test(rawTitle) ? rawTitle : "";
  return liveTitle || progName || "Terminal";
}

export function mark(t, status, compact = false, m = null) {
  const badgeSize = m?.badge ?? 10.5;
  const badgeH = m ? Math.max(15, Math.round(18 * m.scale)) : 18;
  const spinSize = m?.smIcon ?? 12;
  const dotSize = m ? Math.max(6, Math.round(7 * m.scale)) : 7;
  if (status === "blocked") {
    return h_flex().h(badgeH).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
      .bg(t.blocked + "26").text_color(t.blocked).text_size(badgeSize).font_semibold().child(compact ? "!" : "Needs you");
  }
  const slot = h_flex().w(Math.max(12, spinSize + 2)).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(spinSize).text_color(t.working).spin(900));
  const dot = div().size(dotSize).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

function treeConnectors(lines, rowH, t, slotW) {
  const mid = Math.round(rowH / 2);
  const half = Math.floor(slotW / 2);
  return h_flex().flex_none().h(rowH).items_start().children(lines.map((token, idx) => {
    const kind = token.length > 1 ? token[1] : "";
    const line = token ? token[0] : "";
    const color = kind === "f" ? t.accent + "cc" : (kind === "s" ? t.dim + "48" : t.border);
    const stroke = kind === "s" ? 1 : 1.5;
    const x = idx === 0 ? 0 : half;
    const armW = Math.max(4, slotW - x - (idx === 0 ? 2 : 0));
    if (line === "│") {
      return div().relative().w(slotW).h(rowH).flex_none()
        .child(div().absolute().left(x).top(0).bottom(0).w(stroke).bg(color));
    }
    if (line === "├") {
      return div().relative().w(slotW).h(rowH).flex_none()
        .child(div().absolute().left(x).top(0).bottom(0).w(stroke).bg(color))
        .child(div().absolute().left(x).top(mid - Math.floor(stroke / 2)).w(armW).h(stroke).bg(color));
    }
    if (line === "└") {
      return div().relative().w(slotW).h(rowH).flex_none()
        .child(div().absolute().left(x).top(0).h(mid + 1).w(armW)
          .border_l(stroke).border_b(stroke).border_color(color).rounded_bl(4));
    }
    return div().w(slotW).h(rowH).flex_none();
  }));
}

function liveSessionIdFor(agent, pane, term) {
  if (!term || appKeyFor(agent, pane, term) !== "antigravity") return "";
  const labelApp = normalizeAppTag(term.labels?.["herdr.session_app"]);
  const labelSid = (!labelApp || labelApp === "antigravity") ? (term.labels?.["herdr.session_id"]?.trim() || "") : "";
  const argvSid = sessionIdFromArgv(term.foreground?.argv) || sessionIdFromArgv(term.argv);
  return labelSid || argvSid || "";
}

export function buildSpaceForkForest(items, storeEdges = {}, sidByAddr = new Map(), allLiveSids = new Set(), termsByAddr = new Map()) {
  if (!items?.length) return [];
  const edges = storeEdges && typeof storeEdges === "object" ? storeEdges : {};
  const childrenMap = new Map();
  for (const [cid, edge] of Object.entries(edges)) {
    if (!edge?.parentId) continue;
    if (!childrenMap.has(edge.parentId)) childrenMap.set(edge.parentId, []);
    childrenMap.get(edge.parentId).push(cid);
  }

  const spaceLiveBySid = new Map();
  const duplicateItems = [];
  for (const item of items) {
    const sid = sidByAddr.get(item.agent.address) || "";
    if (sid) {
      if (!spaceLiveBySid.has(sid)) spaceLiveBySid.set(sid, item);
      else duplicateItems.push(item);
    }
  }

  const trueRootOf = (sid) => {
    let cur = sid;
    const seen = new Set([cur]);
    while (edges[cur]?.parentId && !seen.has(edges[cur].parentId)) {
      cur = edges[cur].parentId;
      seen.add(cur);
    }
    return cur;
  };

  const familyStats = (rootSid) => {
    const seen = new Set();
    const stack = [rootSid];
    const closedSids = [];
    let live = 0;
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (allLiveSids.has(cur)) live++;
      else closedSids.push(cur);
      for (const ch of childrenMap.get(cur) ?? []) {
        if (!seen.has(ch)) stack.push(ch);
      }
    }
    return { total: seen.size, live, closedSids };
  };

  const borrowLaunchSpec = (subtrees, edge) => {
    if (Array.isArray(edge?.launchFlags) || Array.isArray(edge?.launchPrefix)) {
      return {
        prefix: edge.launchPrefix?.length ? edge.launchPrefix : ["agy"],
        flags: edge.launchFlags ?? [],
      };
    }
    const stack = [...subtrees];
    while (stack.length) {
      const n = stack.shift();
      if (n.kind === "live") {
        const t = termsByAddr.get(n.item.agent.address);
        if (t) return extractAgyLaunchSpec(t);
      }
      if (n.children?.length) stack.push(...n.children);
    }
    return { prefix: ["agy"], flags: [] };
  };

  const buildSubtree = (curSid, visited) => {
    if (visited.has(curSid)) return [];
    visited.add(curSid);
    const rawKids = [...(childrenMap.get(curSid) ?? [])].sort(
      (a, b) => (edges[a]?.forkedAt ?? 0) - (edges[b]?.forkedAt ?? 0),
    );
    const subtrees = rawKids.flatMap(cid => buildSubtree(cid, visited));

    if (spaceLiveBySid.has(curSid)) {
      return [{ kind: "live", item: spaceLiveBySid.get(curSid), sid: curSid, children: subtrees }];
    }
    if (!subtrees.length) return [];
    // Parent is live in another space: promote local descendants without duplicating parent as ghost
    if (allLiveSids.has(curSid)) return subtrees;
    // Compress consecutive closed ancestors into a single nearest ghost parent row
    if (subtrees.length === 1 && subtrees[0].kind === "ghost") return subtrees;

    const selfEdge = edges[curSid] ?? null;
    const kidTitle = rawKids.map(cid => edges[cid]?.sourceTitle?.trim()).find(Boolean) || "";
    const kidMeta = rawKids.map(cid => edges[cid]).find(e => e?.cwd || e?.space) ?? null;
    const title = kidTitle || selfEdge?.sourceTitle?.trim() || curSid.slice(0, 8);
    const cwd = selfEdge?.cwd || kidMeta?.cwd || "";
    const spaceId = selfEdge?.space || kidMeta?.space || subtrees[0]?.item?.agent?.space || null;
    const launchSpec = borrowLaunchSpec(subtrees, selfEdge ?? kidMeta);

    return [{
      kind: "ghost",
      sid: curSid,
      title,
      cwd,
      spaceId,
      launchSpec,
      children: subtrees,
    }];
  };

  const collectGhosts = (nodes, out = new Set()) => {
    for (const n of nodes) {
      if (n.kind === "ghost") out.add(n.sid);
      if (n.children?.length) collectGhosts(n.children, out);
    }
    return out;
  };

  const forest = [];
  const emittedFamilies = new Set();

  for (const item of items) {
    if (duplicateItems.includes(item)) continue;
    const sid = sidByAddr.get(item.agent.address) || "";
    const inGraph = Boolean(sid) && (Boolean(edges[sid]) || childrenMap.has(sid));
    if (!inGraph) {
      forest.push({
        kind: "live",
        item,
        sid,
        rootSid: sid,
        famTotal: 1,
        famLive: 1,
        closedNonGhost: 0,
        children: [],
      });
      continue;
    }
    const rootSid = trueRootOf(sid);
    if (emittedFamilies.has(rootSid)) continue;
    emittedFamilies.add(rootSid);

    const built = buildSubtree(rootSid, new Set());
    const stats = familyStats(rootSid);
    const shownGhosts = collectGhosts(built);
    const closedNonGhost = stats.closedSids.filter(s => !shownGhosts.has(s)).length;

    built.forEach((node, i) => {
      node.rootSid = rootSid;
      node.famTotal = stats.total;
      node.famLive = stats.live;
      node.closedNonGhost = i === 0 ? closedNonGhost : 0;
      forest.push(node);
    });
  }

  for (const item of duplicateItems) {
    forest.push({
      kind: "live",
      item,
      sid: sidByAddr.get(item.agent.address) || "",
      rootSid: "",
      famTotal: 1,
      famLive: 1,
      closedNonGhost: 0,
      children: [],
    });
  }

  return forest;
}

function collectLiveItemsFromForest(nodes, out = []) {
  for (const n of nodes) {
    if (n.kind === "live") out.push(n.item);
    if (n.children?.length) collectLiveItemsFromForest(n.children, out);
  }
  return out;
}

function countExtraForestRows(nodes) {
  let extra = 0;
  const walk = (list) => {
    for (const n of list) {
      if (n.kind === "ghost") extra++;
      if (n.closedNonGhost > 0) extra++;
      if (n.children?.length) walk(n.children);
    }
  };
  walk(nodes);
  return extra;
}

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.hovered = null;
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
      localStorage.setItem("agents.changed", JSON.stringify(this.changed));
    }
  }

  prepare(orderedSpaces) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const sessionCache = syncSessionTitles(all, this.persist);
    const list = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const buildTree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...buildTree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, buildTree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const combinedStatus = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);

    const top = list
      .filter(a => a.pinned || !nested.has(a.address))
      .map(a => ({ agent: a, state: combinedStatus(a) }));

    const spaceIds = new Set(orderedSpaces.map(s => s.id));
    const bySpace = new Map();
    const orphans = [];
    for (const item of top) {
      const sid = item.agent.space;
      if (sid && spaceIds.has(sid)) {
        if (!bySpace.has(sid)) bySpace.set(sid, []);
        bySpace.get(sid).push(item);
      } else {
        orphans.push(item);
      }
    }

    const spotlight = top
      .filter(item => item.agent.pinned || item.state === "blocked")
      .sort((a, b) => Number(Boolean(b.agent.pinned)) - Number(Boolean(a.agent.pinned))
        || urgency(b.state) - urgency(a.state)
        || (this.changed[b.agent.address]?.at ?? 0) - (this.changed[a.agent.address]?.at ?? 0)
        || b.agent.seq - a.agent.seq);

    const ordered = [];
    const allPanes = panes();
    const byAddr = new Map(all.map(t => [t.address, t]));
    const paneByTerm = new Map(allPanes.filter(p => p.terminal).map(p => [p.terminal, p]));
    const sidByAddr = new Map();
    const allLiveSids = new Set();
    for (const item of top) {
      const addr = item.agent.address;
      const sid = liveSessionIdFor(item.agent, paneByTerm.get(addr), byAddr.get(addr));
      if (sid) {
        sidByAddr.set(addr, sid);
        allLiveSids.add(sid);
      }
    }
    const storeEdges = readForkStore().edges;
    const forestBySpace = new Map();
    for (const s of orderedSpaces) {
      const spItems = bySpace.get(s.id) ?? [];
      const forest = buildSpaceForkForest(spItems, storeEdges, sidByAddr, allLiveSids, byAddr);
      forestBySpace.set(s.id, forest);
      collectLiveItemsFromForest(forest, ordered);
    }
    const orphanForest = buildSpaceForkForest(orphans, storeEdges, sidByAddr, allLiveSids, byAddr);
    collectLiveItemsFromForest(orphanForest, ordered);

    // Non-agent terminal panes grouped by space (pane-level, matching agents()).
    const tabMetaById = new Map();
    for (const s of orderedSpaces) {
      for (const tab of s.tabs ?? []) {
        tabMetaById.set(tab.id, { spaceId: s.id, spaceName: s.name, tab });
      }
    }
    const paneCountByTab = new Map();
    for (const p of allPanes) {
      paneCountByTab.set(p.tab, (paneCountByTab.get(p.tab) ?? 0) + 1);
    }
    const agentPaneIds = new Set(list.map(a => a.pane).filter(Boolean));
    const agentAddrs = new Set(list.map(a => a.address));
    const terminalsBySpace = new Map();
    allPanes.forEach((p, paneOrder) => {
      if (!p.terminal) return;
      if (agentPaneIds.has(p.pane) || agentAddrs.has(p.terminal) || nested.has(p.terminal)) return;
      const meta = tabMetaById.get(p.tab);
      if (!meta) return;
      const count = paneCountByTab.get(p.tab) ?? 1;
      const baseTitle = terminalLabel(p, meta.tab, count);
      const entry = {
        pane: p,
        tab: meta.tab,
        spaceId: meta.spaceId,
        spaceName: meta.spaceName,
        term: byAddr.get(p.terminal) ?? null,
        baseTitle,
        title: baseTitle,
        paneOrder,
      };
      if (!terminalsBySpace.has(meta.spaceId)) terminalsBySpace.set(meta.spaceId, []);
      terminalsBySpace.get(meta.spaceId).push(entry);
    });
    for (const spTerms of terminalsBySpace.values()) {
      spTerms.sort((a, b) => (a.tab.index ?? 0) - (b.tab.index ?? 0) || a.paneOrder - b.paneOrder);
      const groups = new Map();
      for (const entry of spTerms) {
        if (!groups.has(entry.baseTitle)) groups.set(entry.baseTitle, []);
        groups.get(entry.baseTitle).push(entry);
      }
      for (const group of groups.values()) {
        if (group.length <= 1) continue;
        const tabIds = new Set(group.map(x => x.tab.id));
        const allDistinctNumericTabs = tabIds.size === group.length
          && group.every(x => /^\d+$/.test(x.tab?.name ?? ""));
        group.forEach((entry, i) => {
          entry.title = `${entry.baseTitle} · ${allDistinctNumericTabs ? entry.tab.name : i + 1}`;
        });
      }
    }

    setAgentOrder(ordered.map(({ agent }) => agent.address));

    const titles = labelsFor(ordered.map(({ agent }) => agent), all, sessionCache, allPanes);
    const curFocus = focused();
    const needsCount = top.filter(item => item.state === "blocked").length;

    return {
      now,
      listed,
      helpers,
      titles,
      shown: curFocus?.agent,
      paneByTerm,
      curFocus,
      bySpace,
      terminalsBySpace,
      forestBySpace,
      orphanForest,
      orphans,
      spotlight,
      ordered,
      totalCount: list.length,
      needsCount,
      extraRowsFor: (spaceId) => countExtraForestRows(spaceId ? (forestBySpace.get(spaceId) ?? []) : orphanForest),
    };
  }

  agentRow(t, a, labelInfo, members, now, m, opts) {
    const {
      prefix = "agent",
      lines = [],
      baseIndent = 0,
      rootIndent = null,
      showSpace = false,
      folded = false,
      forced = false,
      forkDepth = 0,
      cappedDepth = false,
      famTotal = 1,
      rootSid = "",
      onActivate = null,
      width = DEFAULT_SIDEBAR_WIDTH,
    } = opts;
    const compactMark = width < 195;
    const tightRow = width < 180;
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const hoverKey = `${prefix}:${a.address}`;
    const duration = age(now - (this.changed[a.address]?.at ?? now));
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = forkDepth > 0
      ? svg("mods/workspace-chrome/git-branch.svg").size(Math.max(11, m.subIcon - 1)).flex_none().text_color(t.accent)
      : appIcon(a.program, m.subIcon, t);
    const { label, detail } = labelInfo ?? { label: a.program?.name || "", detail: null };
    const title = showSpace
      ? a.space_name || label
      : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const rowH = m.subRowH;
    const slotW = Math.max(14, m.subIcon);
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;

    return h_flex()
      .id(`${prefix}-${a.address}`)
      .h(rowH)
      .pl(lines.length ? treeIndent : 8)
      .pr(8)
      .gap(5)
      .rounded(7)
      .flex_none()
      .items_center()
      .text_size(showSpace ? m.base : Math.max(10, m.base - 0.5))
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover))
      .cursor_pointer()
      .tooltip([a.space_name, detail, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = hoverKey;
        else if (this.hovered === hoverKey) this.hovered = null;
        cx.notify();
      })
      .on_click(() => {
        run("pane.focus", { pane: a.pane });
        onActivate?.();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        onActivate?.();
        openOverlay({
          mod: "unified-side",
          kind: "popup",
          width: 216,
          props: { menu: "agent", terminal: a.address, pane: a.pane, tab: a.tab, space: a.space },
        });
      })
      .child(h_flex().flex_none().items_center()
        .when(lines.length > 0, el => el.child(treeConnectors(lines, rowH, t, slotW)))
        .when(Boolean(pic), el => el.child(
          h_flex().id(`${prefix}-icon-${a.address}`).w(slotW).h(rowH).flex_none().items_center().justify_center()
            .when(!showSpace && members.length > 0 && !forced, iconEl => iconEl
              .tooltip(folded ? "Show helpers" : "Hide helpers")
              .on_click(toggle))
            .child(pic),
        )))
      .child(h_flex().flex_1().min_w(0).items_center().gap(4)
        .when(cappedDepth, el => el.child(div().flex_none().text_size(m.sub).text_color(t.accent).child("↳")))
        .child(div().min_w(0).max_w(showSpace && detail ? 112 : 260).truncate()
          .text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground)
          .child(title))
        .when(showSpace && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine) && !tightRow, el => el.child(div().text_size(m.tiny).text_color(t.dim).child(machine)))
      .when(!showSpace && forkDepth === 0 && famTotal > 1, el => el.child(
        h_flex().id(`${prefix}-fork-tree-${a.address}`).h(Math.max(15, Math.round(16 * m.scale))).px(4).gap(2).flex_none()
          .items_center().rounded(4).bg(t.accent + "18").text_size(m.tiny).font_semibold().text_color(t.accent)
          .hover(s => s.bg(t.accent + "32")).cursor_pointer()
          .tooltip(`Show Fork Tree (${famTotal} branches)`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onActivate?.();
            openForkTree({ terminal: a.address, pane: a.pane, tab: a.tab, space: a.space, rootSid });
          })
          .child(svg("mods/workspace-chrome/branch.svg").size(Math.max(10, m.chevron - 1)).flex_none())
          .child(String(famTotal)),
      ))
      .when(!showSpace && members.length > 0 && folded, el => el.child(h_flex().id(`${prefix}-helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(m.tiny).text_color(t[helperStatus] ?? t.dim)
        .h(Math.max(15, Math.round(16 * m.scale))).px(3).rounded(4).cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click(toggle).tooltip("Show helpers")
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(Math.max(9, m.chevron - 1)))
        .child(String(members.length))))
      .when(this.hovered === hoverKey, el => el.child(
        div().id(`${prefix}-pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(m.smIcon))))
      .when(this.hovered !== hoverKey && !tightRow, el => el.child(div().flex_none().text_size(m.sub).text_color(t.dim).child(duration)))
      .child(mark(t, showSpace ? (a.status === "blocked" ? "blocked" : a.status) : a.status, compactMark, m));
  }

  ghostParentRow(t, ghost, lines, baseIndent, m, rootIndent = null, onActivate = null, width = DEFAULT_SIDEBAR_WIDTH) {
    const tightRow = width < 180;
    const rowH = m.subRowH;
    const slotW = Math.max(14, m.subIcon);
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;
    const resume = () => {
      onActivate?.();
      launchAgyConversation({
        sessionId: ghost.sid,
        spaceId: ghost.spaceId,
        cwd: ghost.cwd,
        launchSpec: ghost.launchSpec,
      });
    };
    const showTree = () => {
      onActivate?.();
      openForkTree({ knownSid: ghost.sid, rootSid: ghost.rootSid || ghost.sid, space: ghost.spaceId });
    };

    return h_flex()
      .id(`ghost-${ghost.sid}`)
      .h(rowH)
      .pl(lines.length ? treeIndent : 8)
      .pr(8)
      .gap(5)
      .rounded(7)
      .flex_none()
      .items_center()
      .text_size(Math.max(10, m.base - 0.5))
      .hover(s => s.bg(t.hover))
      .cursor_pointer()
      .tooltip(`Closed parent conversation (${ghost.sid.slice(0, 8)}) — click to Resume, right-click for Fork Tree`)
      .on_click(resume)
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        showTree();
      })
      .child(h_flex().flex_none().items_center()
        .when(lines.length > 0, el => el.child(treeConnectors(lines, rowH, t, slotW)))
        .child(h_flex().w(slotW).h(rowH).flex_none().items_center().justify_center()
          .child(svg("mods/workspace-chrome/branch.svg").size(Math.max(11, m.subIcon - 1)).flex_none().text_color(t.dim).opacity(0.65))))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(ghost.title))
      .when(ghost.famTotal > 1, el => el.child(
        h_flex().id(`ghost-tree-${ghost.sid}`).h(Math.max(15, Math.round(16 * m.scale))).px(4).gap(2).flex_none()
          .items_center().rounded(4).bg(t.accent + "18").text_size(m.tiny).font_semibold().text_color(t.accent)
          .hover(s => s.bg(t.accent + "32")).cursor_pointer()
          .tooltip(`Show Fork Tree (${ghost.famTotal} branches)`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); showTree(); })
          .child(svg("mods/workspace-chrome/branch.svg").size(Math.max(10, m.chevron - 1)).flex_none())
          .child(String(ghost.famTotal)),
      ))
      .when(!tightRow, el => el.child(h_flex().h(Math.max(15, Math.round(16 * m.scale))).px(4).flex_none().items_center().rounded(4)
        .border_1().border_color(t.border).text_size(m.tiny).text_color(t.dim)
        .child("Resume")));
  }

  closedSummaryRow(t, node, lines, baseIndent, m, rootIndent = null, onActivate = null) {
    const rowH = m.helperRowH;
    const slotW = Math.max(14, m.subIcon);
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;
    const count = node.closedNonGhost;
    const target = node.kind === "live"
      ? { terminal: node.item.agent.address, pane: node.item.agent.pane, tab: node.item.agent.tab, space: node.item.agent.space, rootSid: node.rootSid }
      : { knownSid: node.sid, rootSid: node.rootSid || node.sid, space: node.spaceId };
    return h_flex()
      .id(`closed-summary-${node.rootSid || node.sid}`)
      .h(rowH)
      .pl(treeIndent)
      .pr(8)
      .gap(5)
      .rounded(6)
      .flex_none()
      .items_center()
      .text_size(m.hint)
      .text_color(t.dim)
      .hover(s => s.bg(t.hover).text_color(t.accent))
      .cursor_pointer()
      .tooltip("Open Fork Tree to inspect or resume closed branches")
      .on_click(() => {
        onActivate?.();
        openForkTree(target);
      })
      .child(treeConnectors(lines, rowH, t, slotW))
      .child(div().flex_1().min_w(0).truncate()
        .child(`${count} closed ${count === 1 ? "branch" : "branches"} · Show tree`));
  }

  helperRow(t, parent, kid, { shown, listed, paneByTerm, curFocus }, leadLines, baseIndent, m, rootIndent = null, onActivate = null, hasSiblingsAfter = false, width = DEFAULT_SIDEBAR_WIDTH) {
    const { terminal: k, status, lines } = kid;
    const helperPane = paneByTerm.get(k.address);
    const isFocused = k.address === shown || Boolean(helperPane?.focused) || curFocus?.terminal === k.address;
    const slotW = Math.max(14, m.subIcon);
    const pic = appIcon(k.program, Math.max(10, m.subIcon - 2), t);
    const styledLines = lines.map((ch, idx) => {
      if (idx === 0 && hasSiblingsAfter) {
        if (ch === "└") return "├s";
        if (ch === "") return "│s";
      }
      return ch ? `${ch}s` : "";
    });
    const fullLines = [...leadLines, ...styledLines];
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;
    return h_flex()
      .id(`helper-${parent.address}-${k.address}`)
      .h(m.helperRowH)
      .pl(treeIndent)
      .pr(8)
      .gap(5)
      .rounded(7)
      .flex_none()
      .items_center()
      .when(isFocused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover))
      .cursor_pointer()
      .on_click(() => {
        if (helperPane?.pane) run("pane.focus", { pane: helperPane.pane });
        else run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address });
        onActivate?.();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        onActivate?.();
        openOverlay({
          mod: "unified-side",
          kind: "popup",
          width: 216,
          props: {
            menu: "helper", terminal: k.address, pane: helperPane?.pane ?? null,
            tab: helperPane?.tab ?? null, space: parent.space,
          },
        });
      })
      .child(h_flex().flex_none().items_center()
        .child(treeConnectors(fullLines, m.helperRowH, t, slotW))
        .when(Boolean(pic), el => el.child(
          h_flex().w(slotW).h(m.helperRowH).pl(3).flex_none().items_center().justify_center().opacity(0.65).child(pic),
        )))
      .child(div().flex_1().min_w(0).truncate().text_size(m.sub)
        .text_color(isFocused ? t.foreground : t.dim)
        .child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, width < 195, m));
  }

  spotlightRows(t, data, m, onActivate = null, width = DEFAULT_SIDEBAR_WIDTH) {
    return data.spotlight.map(({ agent: a, state }) => {
      const displayAgent = state === "blocked" && a.status !== "blocked" ? { ...a, status: "blocked" } : a;
      return this.agentRow(t, displayAgent, data.titles.get(a.address), data.helpers.get(a.address) ?? [], data.now, m, {
        prefix: "spotlight",
        showSpace: true,
        onActivate,
        width,
      });
    });
  }

  spotlightSection(t, data, m, width = DEFAULT_SIDEBAR_WIDTH) {
    if (!data.spotlight.length) return [];
    const hasBlocked = data.spotlight.some(x => x.state === "blocked");
    const hasPinned = data.spotlight.some(x => x.agent.pinned);
    const title = hasBlocked && hasPinned ? "Attention & Pinned"
      : hasBlocked ? "Needs you"
      : "Pinned";
    return [
      v_flex()
        .id("unified-spotlight")
        .flex_none()
        .mb(6)
        .pb(6)
        .border_b(1)
        .border_color(t.border)
        .child(h_flex().h(Math.max(20, m.headH - 4)).px(8).gap(6).items_center().text_size(m.sub).font_medium()
          .text_color(hasBlocked ? t.blocked : t.dim)
          .child(div().min_w(0).truncate().child(title))
          .child(div().flex_none().text_color(t.dim).opacity(0.8).child(String(data.spotlight.length))))
        .children(this.spotlightRows(t, data, m, null, width)),
    ];
  }

  terminalRow(t, item, lines, baseIndent, m, rootIndent = null, onActivate = null, width = DEFAULT_SIDEBAR_WIDTH) {
    const { pane: p, spaceId, spaceName, title } = item;
    const rowH = m.subRowH;
    const slotW = Math.max(14, m.subIcon);
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;
    const machine = p.terminal?.includes("/") ? p.terminal.split("/")[0] : null;
    const pic = terminalProgramIcon(p.program, Math.max(11, m.subIcon - 1), p.focused ? t.foreground : t.dim);
    const cwd = shortFolder(p.cwd);
    const tip = [spaceName, title, cwd, machine].filter(Boolean).join(" · ");

    return h_flex()
      .id(`term-pane-${p.pane}`)
      .h(rowH)
      .pl(lines.length ? treeIndent : 8)
      .pr(8)
      .gap(5)
      .rounded(7)
      .flex_none()
      .items_center()
      .text_size(Math.max(10, m.base - 0.5))
      .when(p.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover))
      .cursor_pointer()
      .tooltip(tip)
      .on_click(() => {
        run("pane.focus", { pane: p.pane });
        onActivate?.();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        onActivate?.();
        openOverlay({
          mod: "unified-side",
          kind: "popup",
          width: 216,
          props: { menu: "terminal", terminal: p.terminal, pane: p.pane, tab: p.tab, space: spaceId },
        });
      })
      .child(h_flex().flex_none().items_center()
        .when(lines.length > 0, el => el.child(treeConnectors(lines, rowH, t, slotW)))
        .child(h_flex().w(slotW).h(rowH).flex_none().items_center().justify_center().child(pic)))
      .child(div().flex_1().min_w(0).truncate()
        .text_color(p.focused ? t.foreground : t.muted)
        .child(title))
      .when(Boolean(machine) && width >= 180, el => el.child(div().flex_none().text_size(m.tiny).text_color(t.dim).child(machine)));
  }

  treeRowsForItems(t, items, data, m, baseIndent = 0, opts = {}) {
    const { onActivate = null, rootIndent = null, spaceId = null, width = DEFAULT_SIDEBAR_WIDTH } = opts;
    const spaceTerms = spaceId ? (data.terminalsBySpace?.get(spaceId) ?? []) : [];
    if (!items?.length && !spaceTerms.length) return [];
    const choices = helperChoices();
    const forest = spaceId
      ? (data.forestBySpace?.get(spaceId) ?? [])
      : (data.orphanForest ?? []);

    // Fallback when caller didn't pass spaceId and forest isn't pre-matched
    const roots = forest.length ? forest : (items ?? []).map(item => ({
      kind: "live", item, sid: "", rootSid: "", famTotal: 1, famLive: 1, closedNonGhost: 0, children: [],
    }));

    const out = [];
    const renderNode = (node, leadCols, isLast, depth, hasClosedTail) => {
      const cappedDepth = depth > 2;
      const effectiveLead = cappedDepth ? leadCols.slice(0, 2) : leadCols;
      const myConnector = depth === 0
        ? (isLast ? "└" : "├")
        : (isLast ? "└f" : "├f");
      const myLines = [...effectiveLead, myConnector];
      const nextLead = cappedDepth
        ? effectiveLead
        : [...effectiveLead, isLast ? "" : (depth === 0 ? "│" : "│f")];

      const hasForkKids = Boolean(node.children?.length);
      const hasClosedRow = depth === 0 && node.closedNonGhost > 0;

      if (node.kind === "ghost") {
        out.push(this.ghostParentRow(t, node, myLines, baseIndent, m, rootIndent, onActivate, width));
      } else {
        const a = node.item.agent;
        const kids = data.helpers.get(a.address) ?? [];
        const forced = kids.some(k => k.status === "blocked");
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        out.push(this.agentRow(t, a, data.titles.get(a.address), kids, data.now, m, {
          prefix: "agent",
          lines: myLines,
          baseIndent,
          rootIndent,
          showSpace: false,
          folded,
          forced,
          forkDepth: depth,
          cappedDepth,
          famTotal: node.famTotal ?? 1,
          rootSid: node.rootSid || node.sid || "",
          onActivate,
          width,
        }));
        if (!folded && kids.length) {
          const siblingsAfterHelpers = hasForkKids || hasClosedRow;
          for (const k of kids) {
            out.push(this.helperRow(t, a, k, data, nextLead, baseIndent, m, rootIndent, onActivate, siblingsAfterHelpers, width));
          }
        }
      }

      if (hasForkKids) {
        node.children.forEach((ch, cIdx) => {
          const chLast = cIdx === node.children.length - 1 && !hasClosedRow;
          renderNode(ch, nextLead, chLast, depth + 1, false);
        });
      }

      if (hasClosedRow) {
        out.push(this.closedSummaryRow(t, node, [...nextLead, "└s"], baseIndent, m, rootIndent, onActivate));
      }
    };

    roots.forEach((root, idx) => {
      renderNode(root, [], idx === roots.length - 1 && spaceTerms.length === 0, 0, false);
    });
    spaceTerms.forEach((termItem, idx) => {
      const connector = idx === spaceTerms.length - 1 ? "└" : "├";
      out.push(this.terminalRow(t, termItem, [connector], baseIndent, m, rootIndent, onActivate, width));
    });
    return out;
  }

  railSpotlight(t, data, onOpenSpotlight) {
    if (!data.spotlight.length) return [];
    const shown = data.spotlight.slice(0, RAIL.maxSpotlight);
    const overflow = data.spotlight.length - shown.length;
    const cells = shown.map(({ agent: a, state }, i) => {
      const detail = data.titles.get(a.address)?.detail;
      const ringBg = a.focused ? t.selected : t.chrome;
      const badge = railStatusBadge(t, state, { ringBg });
      const tag = state === "blocked" ? "Needs you" : "Pinned";
      return h_flex().flex_none().justify_center().child(
        h_flex().id(`rail-spot-${a.address}`).relative()
          .w(RAIL.cellW).h(RAIL.cellH).rounded(7).flex_none().items_center().justify_center()
          .cursor_pointer()
          .when(a.focused, el => el.bg(t.selected))
          .when(!a.focused, el => el.hover(s => s.bg(t.hover)))
          .tooltip([tag, a.space_name, detail].filter(Boolean).join(" · "))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            openOverlay({
              mod: "unified-side",
              kind: "popup",
              width: 216,
              props: { menu: "agent", terminal: a.address, pane: a.pane, tab: a.tab, space: a.space },
            });
          })
          .child(appIcon(a.program, RAIL.icon, t) ?? div().text_size(11).text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .when(Boolean(a.pinned), el => el.child(div().absolute().top(3).left(3).size(5).rounded_full().bg(t.accent)))
          .when(Boolean(badge), el => el.child(badge)),
      );
    });
    if (overflow > 0) {
      const restHasBlocked = data.spotlight.slice(RAIL.maxSpotlight).some(x => x.state === "blocked");
      cells.push(h_flex().flex_none().justify_center().child(
        h_flex().id("rail-spot-more").w(RAIL.cellW).h(26).rounded(7).flex_none()
          .items_center().justify_center().cursor_pointer()
          .bg(restHasBlocked ? t.blocked + "26" : t.hover)
          .text_size(10.5).font_bold()
          .text_color(restHasBlocked ? t.blocked : t.foreground)
          .hover(s => s.bg(restHasBlocked ? t.blocked + "38" : t.selected))
          .tooltip(`View all ${data.spotlight.length} attention & pinned agents`)
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            onOpenSpotlight?.(railFlyoutAt(e));
          })
          .child(`+${overflow}`),
      ));
    }
    return cells;
  }

  railOrphanButton(t, data, onOpenOrphans) {
    if (!data.orphans.length) return null;
    const summary = summarizeSpaceAgents(data.orphans);
    const first = data.orphans[0].agent;
    const badge = railStatusBadge(t, summary.top, { blockedCount: summary.blockedCount, ringBg: t.chrome });
    const countBadge = railCountBadge(t, summary.count, t.chrome);
    return h_flex().flex_none().justify_center().child(
      h_flex().id("rail-orphans").relative()
        .w(RAIL.cellW).h(RAIL.cellH).rounded(7).flex_none().items_center().justify_center()
        .border(1).border_dashed().border_color(t.border)
        .text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(`Other agents · ${summary.count}`)
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          onOpenOrphans?.(railFlyoutAt(e));
        })
        .child(appIcon(first.program, RAIL.icon, t) ?? svg("mods/workspace-chrome/server.svg").size(RAIL.icon).text_color(t.muted))
        .when(Boolean(countBadge), el => el.child(countBadge))
        .when(Boolean(badge), el => el.child(badge)),
    );
  }
}
