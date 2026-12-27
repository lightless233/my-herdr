import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, exec, keys, knownAgents, machines, openOverlay, panes, props, run, setShared, shared, spaces, terminals, window } from "herdr";
import { coreMachines, DEFAULT_COLOR, PALETTE, markFill, place } from "./spaces.js";
import { canForkTarget, openForkRunner } from "./fork.js";
import { openForkTree } from "./tree.js";
import { sidebarMetrics } from "./sidebar.js";

const KNOWN_AGENTS_KEY = "new-menu.agents";

export function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function icon(name, size) {
  return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

export function openDetailsDialog(target) {
  openOverlay({
    mod: "unified-side",
    kind: "dialog",
    width: 620,
    height: 560,
    props: { details: target },
  });
}

export class SidebarMenu {
  constructor(options, cx) {
    this.options = options;
    this.at = 0;
    this.colors = false;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (options.menu === "machines") {
      this.scroll = ScrollHandle.new();
      cx.spawn(async cx => {
        try { this.coreMachines = await coreMachines(); cx.notify(); } catch {}
      });
      return;
    }
    if (options.menu === "space-new") {
      this.scroll = ScrollHandle.new();
      const space = spaces().find(s => s.id === options.space) ?? spaces().find(s => s.active) ?? null;
      const machine = space?.machine ?? null;
      const where = machine ?? "";
      this.knownList = shared(KNOWN_AGENTS_KEY)?.[where] ?? [];
      this.knownLoaded = false;
      this.knownFailed = false;
      if (!checking()) {
        cx.spawn(async cx => {
          try {
            this.knownList = await knownAgents({ on: machine });
            this.knownLoaded = true;
            setShared(KNOWN_AGENTS_KEY, { ...(shared(KNOWN_AGENTS_KEY) ?? {}), [where]: this.knownList });
          } catch {
            this.knownFailed = true;
          }
          cx.notify();
        });
      }
      return;
    }
    if (options.menu !== "space") return;
    const space = spaces().find(s => s.id === options.space);
    const cwd = space && place(space, panes());
    if (!cwd) return;
    cx.spawn(async cx => {
      try {
        const on = space.machine;
        const [top, common] = await Promise.all([
          exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
          exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
        ]);
        if (top.code === 0 && common.code === 0) {
          this.git = common.stdout.replace(/\n$/, "") === `${top.stdout.replace(/\n$/, "")}/.git` ? "main" : "linked";
          cx.notify();
        }
      } catch {}
    });
  }

  shortcutHint(name, targetId = null) {
    const k = keys().find(b => b.section === "global"
      && (b.action === name || (targetId && b.action === `${name}:${targetId}`)));
    return formatShortcut(k?.keys, window()?.platform === "macos");
  }

  machines() {
    const close = () => closeOverlay(props().overlay);
    const active = spaces().find(s => s.active)?.machine ?? null;
    const next = machinesFromSpaces();
    const names = new Set([...machines(), ...(this.coreMachines ?? [])].map(m => m.name).filter(Boolean));
    for (const remote of [...names].sort()) {
      if (!next.has(remote)) next.set(remote, null);
    }
    return [
      ...[...next].map(([name, space]) => ({
        label: name ?? "This computer", icon: name ? "server" : "monitor", checked: name === active,
        action: () => {
          close();
          if (space) run("space.select", { id: space.id });
          else run("space.new", { machine: name ?? "" });
        },
      })),
      { label: "Add machine", icon: "plus", action: () => { close(); run("mod.open", { name: "machine-add" }); } },
      { label: "Manage machines", icon: "settings", action: () => { close(); run("app.settings", { section: "machines" }); } },
    ];
  }

  spaceItems() {
    const { space: id } = this.options;
    const command = (label, iconName, name) => ({
      label, icon: iconName, hint: this.shortcutHint(name, id),
      action: () => {
        closeOverlay(props().overlay);
        run(name, { id });
      },
    });
    const worktree = (label, action) => ({
      label, icon: "git-branch",
      action: () => {
        closeOverlay(props().overlay);
        openOverlay({ mod: "worktree", kind: "dialog",
          ...(action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
          props: { space: id, action } });
      },
    });
    return [
      {
        label: "New tab / agent…",
        icon: "plus",
        action: () => {
          closeOverlay(props().overlay);
          openOverlay({
            mod: "unified-side",
            kind: "popup",
            width: 244,
            props: { menu: "space-new", space: id },
          });
        },
      },
      command("Rename", "square-pen", "space.rename"),
      ...(this.git ? [worktree("New worktree", "new"), worktree("Open worktree", "open")] : []),
      ...(this.git === "linked" ? [worktree("Remove worktree", "remove")] : []),
      { label: "Color", icon: "circle-check", action: () => { this.colors = !this.colors; this.colorAt = -1; } },
      { ...command("Close", "x", "space.close"), separated: true },
    ];
  }

  agentItems() {
    const { terminal, pane, tab, space } = this.options;
    const allPanes = panes();
    const paneObj = pane ? allPanes.find(p => p.pane === pane) : null;
    const agent = agents().find(a => a.address === terminal) ?? (pane ? agents().find(a => a.pane === pane) : null);
    const term = terminal ? terminals().find(t => t.address === terminal) : null;
    const pinned = Boolean(agent?.pinned || term?.labels?.["herdr.pinned"]);
    const tabId = tab || agent?.tab || paneObj?.tab || null;
    const panesInTab = tabId ? allPanes.filter(p => p.tab === tabId) : [];
    const singlePane = panesInTab.length === 1;
    const hasManualPane = Boolean(paneObj?.name?.trim());
    const close = () => closeOverlay(props().overlay);

    const renameAction = () => {
      close();
      // Keep single-pane tab & sidebar title in sync: edit tab name unless pane.name already overrides it.
      if (singlePane && tabId && !hasManualPane) run("tab.rename", { id: tabId });
      else if (pane) run("pane.rename", { pane });
    };

    return [
      ...(pane ? [{ label: "Rename", icon: "square-pen", hint: singlePane ? this.shortcutHint("tab.rename") : "", action: renameAction }] : []),
      ...(terminal ? [{
        label: pinned ? "Unpin" : "Pin to top",
        icon: pinned ? "pin-off" : "pin",
        action: () => {
          close();
          run("terminal.pin", { terminal, pinned: !pinned });
        },
      }] : []),
      ...(canForkTarget({ agent, pane: paneObj, term }) ? [
        {
          label: "Fork",
          icon: "git-branch",
          action: () => {
            close();
            openForkRunner({ terminal, pane, tab: tabId, space });
          },
        },
        {
          label: "Show Fork Tree",
          icon: "branch",
          action: () => {
            close();
            openForkTree({ terminal, pane, tab: tabId, space });
          },
        },
      ] : []),
      {
        label: "Details",
        icon: "file-text",
        action: () => {
          close();
          openDetailsDialog({ terminal, pane, tab: tabId, space });
        },
      },
      ...(pane ? [{
        label: "Close",
        icon: "x",
        separated: true,
        action: () => {
          close();
          run("pane.close", { pane });
        },
      }] : []),
    ];
  }

  helperItems() {
    const { terminal, space } = this.options;
    const agent = agents().find(a => a.address === terminal);
    if (agent?.pane) {
      this.options = { ...this.options, pane: agent.pane, tab: agent.tab, space: agent.space };
      return this.agentItems();
    }
    const pane = panes().find(p => p.terminal === terminal);
    if (pane) {
      const owner = spaces().find(s => s.tabs.some(tab => tab.id === pane.tab));
      this.options = { ...this.options, pane: pane.pane, tab: pane.tab, space: owner?.id ?? space };
      return this.terminalItems();
    }
    const term = terminals().find(t => t.address === terminal);
    const name = term?.name || term?.template || term?.program?.name || terminal;
    const close = () => closeOverlay(props().overlay);
    return [
      { label: "Peek", icon: "square", action: () => { close(); run("terminal.peek", { terminal }); } },
      { label: "Keep as tab", icon: "plus", action: () => { close(); run("terminal.keep", { terminal, place: "tab" }); } },
      {
        label: "Details",
        icon: "file-text",
        action: () => {
          close();
          openDetailsDialog({ terminal, space });
        },
      },
      {
        label: "Close",
        icon: "x",
        separated: true,
        action: () => {
          close();
          openOverlay({
            mod: "confirm",
            kind: "dialog",
            width: 420,
            height: 210,
            props: {
              title: "Close helper?",
              detail: `Terminate background helper "${name}" (${terminal})?`,
              command: { name: "terminal.kill", args: { terminal } },
            },
          });
        },
      },
    ];
  }

  tabItems() {
    const { tab: tabId, space, pane: optPane, terminal: optTerm } = this.options;
    const allPanes = panes();
    const tabPanes = allPanes.filter(p => p.tab === tabId);
    const lead = (optPane ? tabPanes.find(p => p.pane === optPane) : null)
      ?? tabPanes.find(p => p.program?.agent)
      ?? tabPanes[0]
      ?? null;
    const terminal = optTerm || lead?.terminal || null;
    const agent = terminal ? agents().find(a => a.address === terminal) : null;
    const term = terminal ? terminals().find(t => t.address === terminal) : null;
    const pinned = Boolean(agent?.pinned || term?.labels?.["herdr.pinned"]);
    const singlePane = tabPanes.length === 1;
    const hasManualPane = Boolean(lead?.name?.trim());
    const close = () => closeOverlay(props().overlay);

    return [
      {
        label: "Rename",
        icon: "square-pen",
        hint: this.shortcutHint("tab.rename"),
        action: () => {
          close();
          if (singlePane && lead?.pane && hasManualPane) run("pane.rename", { pane: lead.pane });
          else run("tab.rename", { id: tabId });
        },
      },
      ...(agent && terminal ? [{
        label: pinned ? "Unpin" : "Pin to top",
        icon: pinned ? "pin-off" : "pin",
        action: () => {
          close();
          run("terminal.pin", { terminal, pinned: !pinned });
        },
      }] : []),
      ...(canForkTarget({ agent, pane: lead, term }) ? [
        {
          label: "Fork",
          icon: "git-branch",
          action: () => {
            close();
            openForkRunner({ terminal, pane: lead?.pane ?? null, tab: tabId, space });
          },
        },
        {
          label: "Show Fork Tree",
          icon: "branch",
          action: () => {
            close();
            openForkTree({ terminal, pane: lead?.pane ?? null, tab: tabId, space });
          },
        },
      ] : []),
      ...(terminal ? [{
        label: "Details",
        icon: "file-text",
        action: () => {
          close();
          openDetailsDialog({ terminal, pane: lead?.pane ?? null, tab: tabId, space });
        },
      }] : []),
      {
        label: "New tab",
        icon: "plus",
        hint: this.shortcutHint("tab.new"),
        action: () => {
          close();
          run("tab.new", { space });
        },
      },
      {
        label: "Close",
        icon: "x",
        hint: this.shortcutHint("tab.close"),
        separated: true,
        action: () => {
          close();
          run("tab.close", { id: tabId });
        },
      },
    ];
  }

  chooseColor(token) {
    const id = this.options.space;
    if (spaces().some(s => s.id === id)) setShared("space.colors", { ...(shared("space.colors") ?? {}), [id]: token });
    closeOverlay(props().overlay);
  }

  terminalItems() {
    const { terminal, pane, tab, space } = this.options;
    const allPanes = panes();
    const paneObj = pane ? allPanes.find(p => p.pane === pane) : null;
    const tabId = tab || paneObj?.tab || null;
    const panesInTab = tabId ? allPanes.filter(p => p.tab === tabId) : [];
    const singlePane = panesInTab.length === 1;
    const hasManualPane = Boolean(paneObj?.name?.trim());
    const close = () => closeOverlay(props().overlay);

    const renameAction = () => {
      close();
      if (singlePane && tabId && !hasManualPane) run("tab.rename", { id: tabId });
      else if (pane) run("pane.rename", { pane });
    };

    return [
      ...(pane ? [{ label: "Rename", icon: "square-pen", hint: singlePane ? this.shortcutHint("tab.rename") : "", action: renameAction }] : []),
      ...(terminal ? [{
        label: "Details",
        icon: "file-text",
        action: () => {
          close();
          openDetailsDialog({ terminal, pane, tab: tabId, space });
        },
      }] : []),
      ...(pane ? [{
        label: "Close",
        icon: "x",
        separated: true,
        action: () => {
          close();
          run("pane.close", { pane });
        },
      }] : []),
    ];
  }

  menuItems() {
    switch (this.options.menu) {
      case "space": return this.spaceItems();
      case "agent": return this.agentItems();
      case "terminal": return this.terminalItems();
      case "helper": return this.helperItems();
      case "tab": return this.tabItems();
      default: return this.machines();
    }
  }

  spaceNewRender(t, m) {
    const close = () => closeOverlay(props().overlay);
    const space = spaces().find(s => s.id === this.options.space) ?? spaces().find(s => s.active) ?? null;
    const activeSpace = spaces().find(s => s.active);
    const launchInSpace = (argv = null) => {
      close();
      if (space?.id && activeSpace?.id !== space.id) {
        run("space.select", { id: space.id });
      }
      run("tab.new", {
        ...(space?.id ? { space: space.id } : {}),
        ...(argv ? { argv } : {}),
      });
    };

    const list = Array.isArray(this.knownList) ? this.knownList : [];
    const installed = list.filter(a => a.installed);
    const choices = this.knownFailed ? installed : [...installed, ...list.filter(a => !a.installed).slice(0, 2)];
    const actionItems = [
      { key: "terminal", enabled: true, action: () => launchInSpace(null) },
      ...choices.map(a => ({ key: a.key, enabled: a.installed, action: () => launchInSpace(a.run) })),
    ];
    const enabledCount = actionItems.filter(x => x.enabled).length;
    if (this.at >= actionItems.length || !actionItems[this.at]?.enabled) this.at = 0;

    const fill = markFill(t, shared("space.colors")?.[space?.id] ?? DEFAULT_COLOR);
    const row = (id, glyph, label, hint, enabled, idx, action) => h_flex()
      .id(`space-new-item-${id}`).h(m.rowH).px(8).gap(9).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled && idx === this.at, el => el.bg(t.selected))
      .when(enabled, el => el.hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => { this.at = idx; action(); cx.notify(); }))
      .child(glyph)
      .child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(hint), el => el.child(div().flex_none().text_size(m.hint).text_color(t.dim).child(hint)));

    const moveSelection = (dir) => {
      if (!enabledCount) return;
      for (let step = 0; step < actionItems.length; step++) {
        this.at = (this.at + (dir > 0 ? 1 : actionItems.length - 1)) % actionItems.length;
        if (actionItems[this.at]?.enabled) break;
      }
    };

    return v_flex().id("sheet-space-new-menu").track_focus(this.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(m.base)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          close();
        } else if (e.key === "up" || e.key === "down") {
          moveSelection(e.key === "down" ? 1 : -1);
          if (choices.length > 9 && this.at > 0) this.scroll?.scroll_to_item(this.at - 1);
        } else if (e.key === "enter") {
          const item = actionItems[this.at];
          if (item?.enabled) item.action();
        } else if (!e.modifiers?.control && !e.modifiers?.platform && !e.modifiers?.alt && /^[1-9]$/.test(e.key)) {
          const agent = installed[Number(e.key) - 1];
          if (!agent) return;
          launchInSpace(agent.run);
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .when(Boolean(space), el => el.child(
        h_flex().h(Math.max(26, m.headH)).px(8).mb(3).gap(7).flex_none().items_center().border_b(1).border_color(t.border)
          .child(div().size(8).rounded(2).flex_none().bg(fill))
          .child(div().flex_1().min_w(0).truncate().text_size(m.sub).font_medium().text_color(t.muted).child(space.name))
          .when(Boolean(space.machine), s => s.child(div().flex_none().text_size(m.tiny).text_color(t.dim).child(space.machine))),
      ))
      .child(row(
        "terminal",
        svg("icons/shell.svg").size(m.subIcon).flex_none().text_color(t.muted),
        "Terminal",
        this.shortcutHint("tab.new"),
        true,
        0,
        () => launchInSpace(null),
      ))
      .child(div().px(8).pt(7).pb(3).flex_none().text_size(m.hint).text_color(t.dim).child("Start an agent"))
      .child(v_flex().id("space-new-agents").w_full().min_h(0)
        .when(choices.length > 9, el => el.h(Math.min(340, m.rowH * 8)).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
        .children(choices.map((a, i) => {
          const glyph = a.icon
            ? (a.tint ? svg(a.icon).size(m.subIcon).flex_none().text_color(t.foreground) : image(a.icon).size(m.subIcon).flex_none())
            : icon("terminal", m.subIcon).text_color(t.muted);
          const hint = a.installed ? (i < 9 ? String(i + 1) : "") : "not installed";
          return row(a.key, glyph, a.name, hint, a.installed, i + 1, () => launchInSpace(a.run));
        }))
        .when(this.knownFailed || list.length === 0, el => el.child(
          div().px(8).py(6).text_size(m.sub).text_color(t.dim)
            .child(this.knownFailed ? "Could not check installed agents" : this.knownLoaded ? "No agents found" : "Checking installed agents…"),
        )));
  }

  render(t) {
    const m = sidebarMetrics();
    if (this.options.menu === "space-new") return this.spaceNewRender(t, m);
    const menu = this.menuItems();
    const selected = shared("space.colors")?.[this.options.space] ?? DEFAULT_COLOR;
    return v_flex().id("sheet-side-menu").track_focus(this.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(m.base)
      .when(Boolean(this.scroll) && menu.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.colors) { this.colors = false; this.colorAt = -1; }
          else closeOverlay(props().overlay);
        } else if (e.key === "up" || e.key === "down") {
          this.colorAt = -1;
          this.at = (this.at + (e.key === "down" ? 1 : menu.length - 1)) % menu.length;
          this.scroll?.scroll_to_item(this.at);
        } else if (this.colors && (e.key === "left" || e.key === "right")) {
          const count = PALETTE.length;
          this.colorAt = this.colorAt < 0 ? (e.key === "right" ? 0 : count - 1)
            : (this.colorAt + (e.key === "right" ? 1 : count - 1)) % count;
        } else if (e.key === "enter") {
          if (this.colors && this.colorAt >= 0) this.chooseColor(PALETTE[this.colorAt][0]);
          else menu[this.at]?.action();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(menu.flatMap((item, i) => {
        const color = item.label === "Color";
        const row = h_flex().id(`menu-item-${i}`).h(m.rowH).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            this.at = i;
            item.action();
            cx.notify();
          })
          .child(icon(item.icon, m.subIcon).text_color(t.muted))
          .child(div().flex_1().truncate().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().flex_none().text_size(m.hint).text_color(t.dim).child(item.hint)))
          .when(item.checked, el => el.child(icon("check", m.subIcon)))
          .when(color, el => el.child(icon(`chevron-${this.colors ? "down" : "right"}`, m.chevron).text_color(t.dim)));
        if (item.separated) return [v_flex().flex_none().child(div().mx(7).my(4).h(1).bg(t.border)).child(row)];
        if (!color || !this.colors) return [row];
        return [row, h_flex().h(33).px(6).gap(3).items_center().children(PALETTE.map(([token, name], j) =>
          h_flex().id(`swatch-${token}`).size(28).items_center().justify_center().rounded(5)
            .tooltip(name).cursor_pointer().hover(s => s.bg(t.hover))
            .when(j === this.colorAt, el => el.bg(t.selected))
            .on_click(() => this.chooseColor(token))
            .child(h_flex().size(16).items_center().justify_center().rounded(4).bg(markFill(t, token))
              .when(token === selected, el => el.child(icon("check", 11).text_color(t.chrome))))))];
      }));
  }
}

function machinesFromSpaces() {
  const result = new Map([[null, null]]);
  for (const space of spaces()) {
    const name = space.machine ?? null;
    if (!result.get(name) || space.active) result.set(name, space);
  }
  return result;
}
