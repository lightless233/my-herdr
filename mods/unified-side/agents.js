import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, openOverlay, run, shared, setShared, setAgentOrder, window, layoutOptions } from "herdr";
import { RAIL, railFlyoutAt } from "./sidebar.js";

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
    if (fromLabel) {
      if (prevTitle !== fromLabel || prevSid !== sid) {
        cache[term.address] = { title: fromLabel, sid };
        dirty = true;
      }
      continue;
    }
    if ((sid && prevSid && prevSid !== sid) || (term.turn === 0 && prevTitle)) {
      delete cache[term.address];
      dirty = true;
      continue;
    }
    if (term.report?.state === "working") {
      const msg = term.report?.msg?.trim();
      if (msg && (prevTitle !== msg || prevSid !== sid)) {
        cache[term.address] = { title: msg, sid };
        dirty = true;
      }
    }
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

function labelsFor(list, all, sessionCache) {
  const byAddr = new Map(all.map(t => [t.address, t]));
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const addr = lead?.terminal ?? lead?.address ?? a.address;
    const term = byAddr.get(addr);
    const program = lead?.program?.name ?? a.program?.name;
    const manualPane = (lead?.name ?? a.pane_name)?.trim();
    const manualTab = tab && tab.named && tab.name !== program ? tab.name : "";
    const sid = term?.labels?.["herdr.session_id"]?.trim() || "";
    const sessionTitle = term?.labels?.["herdr.session_title"]?.trim()
      || (term?.report?.state === "working" ? term.report?.msg?.trim() : "")
      || cachedSessionTitle(sessionCache, addr, sid)
      || "";
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live
      && live !== addr
      && live !== program
      && !path
      && !live.includes("@")
      && live.toLowerCase() !== lead?.program?.key
      && !isCommandShellTitle(live, term);

    let label = "";
    if (manualPane) label = manualPane;
    else if (manualTab && !many) label = manualTab;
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

function treeConnectors(lines, rowH, t) {
  const mid = Math.round(rowH / 2) + 1;
  return lines.map(line => {
    if (line === "│") {
      return div().self_start().w(10).h(rowH).mr(3).flex_none()
        .border_l(1.5).border_color(t.border);
    }
    if (line === "├") {
      return div().relative().self_start().w(10).h(rowH).mr(3).flex_none()
        .border_l(1.5).border_color(t.border)
        .child(div().absolute().left(0).top(mid - 1).w(9).h(1.5).bg(t.border));
    }
    if (line === "└") {
      return div().self_start().w(10).h(mid).mr(3).flex_none()
        .border_l(1.5).border_b(1.5).border_color(t.border).rounded_bl(5);
    }
    return div().w(10).mr(3).flex_none();
  });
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

    const ordered = [
      ...orderedSpaces.flatMap(s => bySpace.get(s.id) ?? []),
      ...orphans,
    ];
    setAgentOrder(ordered.map(({ agent }) => agent.address));

    const titles = labelsFor(ordered.map(({ agent }) => agent), all, sessionCache);
    const shown = focused()?.agent;
    const needsCount = top.filter(item => item.state === "blocked").length;

    return {
      now,
      listed,
      helpers,
      titles,
      shown,
      bySpace,
      orphans,
      spotlight,
      ordered,
      totalCount: list.length,
      needsCount,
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
      onActivate = null,
    } = opts;
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const hoverKey = `${prefix}:${a.address}`;
    const duration = age(now - (this.changed[a.address]?.at ?? now));
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, m.subIcon, t);
    const { label, detail } = labelInfo ?? { label: a.program?.name || "", detail: null };
    const title = showSpace
      ? a.space_name || label
      : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const rowH = m.subRowH;
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;

    return h_flex()
      .id(`${prefix}-${a.address}`)
      .h(rowH)
      .pl(lines.length ? treeIndent : 8)
      .pr(8)
      .gap(6)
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
      .when(lines.length > 0, el => el.children(treeConnectors(lines, rowH, t)))
      .when(Boolean(pic), el => el.child(div().id(`${prefix}-icon-${a.address}`).flex_none().child(pic)
        .when(!showSpace && members.length > 0 && !forced, iconEl => iconEl.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(showSpace && detail ? 112 : 260).truncate()
          .text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground)
          .child(title))
        .when(showSpace && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine), el => el.child(div().text_size(m.tiny).text_color(t.dim).child(machine)))
      .when(!showSpace && members.length > 0, el => el.child(h_flex().id(`${prefix}-helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(m.sub).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(Math.max(16, Math.round(18 * m.scale))).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(m.chevron))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(this.hovered === hoverKey, el => el.child(
        div().id(`${prefix}-pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(m.smIcon))))
      .when(this.hovered !== hoverKey, el => el.child(div().flex_none().text_size(m.sub).text_color(t.dim).child(duration)))
      .child(mark(t, showSpace ? (a.status === "blocked" ? "blocked" : a.status) : a.status, false, m));
  }

  helperRow(t, parent, kid, shown, listed, leadLines, baseIndent, m, rootIndent = null, onActivate = null) {
    const { terminal: k, status, lines } = kid;
    const pic = appIcon(k.program, Math.max(11, m.subIcon - 1), t);
    const fullLines = [...leadLines, ...lines];
    const chevronSlot = Math.max(14, Math.round(16 * m.scale));
    const treeIndent = rootIndent !== null ? rootIndent + baseIndent : 4 + chevronSlot + 6 + Math.round(m.icon / 2) - 1 + baseIndent;
    return h_flex()
      .id(`helper-${parent}-${k.address}`)
      .h(m.helperRowH)
      .pl(treeIndent)
      .pr(8)
      .gap(6)
      .rounded(7)
      .flex_none()
      .items_center()
      .when(k.address === shown, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover))
      .cursor_pointer()
      .on_click(() => {
        run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address });
        onActivate?.();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        onActivate?.();
        openOverlay({
          mod: "unified-side",
          kind: "popup",
          width: 216,
          props: { menu: "helper", terminal: k.address },
        });
      })
      .children(treeConnectors(fullLines, m.helperRowH, t))
      .when(Boolean(pic), el => el.child(pic))
      .child(div().flex_1().min_w(0).truncate().text_size(m.sub)
        .text_color(k.address === shown ? t.foreground : t.muted)
        .child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, false, m));
  }

  spotlightRows(t, data, m, onActivate = null) {
    return data.spotlight.map(({ agent: a, state }) => {
      const displayAgent = state === "blocked" && a.status !== "blocked" ? { ...a, status: "blocked" } : a;
      return this.agentRow(t, displayAgent, data.titles.get(a.address), data.helpers.get(a.address) ?? [], data.now, m, {
        prefix: "spotlight",
        showSpace: true,
        onActivate,
      });
    });
  }

  spotlightSection(t, data, m) {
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
          .child(title)
          .child(div().text_color(t.dim).opacity(0.8).child(String(data.spotlight.length))))
        .children(this.spotlightRows(t, data, m)),
    ];
  }

  treeRowsForItems(t, items, data, m, baseIndent = 0, opts = {}) {
    if (!items?.length) return [];
    const { onActivate = null, rootIndent = null } = opts;
    const choices = helperChoices();
    return items.flatMap(({ agent: a }, idx) => {
      const last = idx === items.length - 1;
      const kids = data.helpers.get(a.address) ?? [];
      const forced = kids.some(k => k.status === "blocked");
      const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
      const row = this.agentRow(t, a, data.titles.get(a.address), kids, data.now, m, {
        prefix: "agent",
        lines: [last ? "└" : "├"],
        baseIndent,
        rootIndent,
        showSpace: false,
        folded,
        forced,
        onActivate,
      });
      if (folded || !kids.length) return [row];
      const lead = [last ? "" : "│"];
      return [row, ...kids.map(k => this.helperRow(t, a.address, k, data.shown, data.listed, lead, baseIndent, m, rootIndent, onActivate))];
    });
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
