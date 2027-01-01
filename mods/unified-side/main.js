import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { checking, closeOverlay, keys, layout, nextCommand, openOverlay, props, run, setShared, settings, shared, spaces, theme, updates, window } from "herdr";
import { AgentList } from "./agents.js";
import { SidebarConfig, openSidebarConfig } from "./config.js";
import { AgentDetails } from "./details.js";
import { ForkRunner } from "./fork.js";
import { ForkTree } from "./tree.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList, markFill, spaceBadge } from "./spaces.js";
import { CHROME_METRICS, RAIL, SIDEBAR, DEFAULT_SIDEBAR_WIDTH, deadZoneSnapTarget, expanded, validExpanded, findNode, formatSidebarFontSize, railWidth, resizeSidebar, sidebarMode, sidebarMetrics, sidebarWidthKey, rememberWidth, toggleSidebar } from "./sidebar.js";

const railDivider = (t, my) => h_flex().w_full().flex_none().justify_center().my(my)
  .child(div().w(24).h(1).bg(t.border));

const FLYOUT_HEADER_H = 38;
const FLYOUT_FOOTER_H = 30;

function spotlightHeight(count, m) {
  return Math.max(20, m.headH - 4) + count * m.subRowH + 13;
}

function spotlightBudget(listHeight, searchRow, m) {
  if (typeof listHeight !== "number" || listHeight <= 0) return null;
  const fixed = (searchRow ? m.searchH + 4 : 0) + m.headH + 1;
  const remaining = listHeight - fixed;
  if (remaining <= 0) return 0;
  return Math.min(Math.floor(listHeight * 0.4), Math.floor(remaining / 2));
}

function flyoutHeight(rowCount, m, hasFooter = false) {
  const footer = hasFooter ? FLYOUT_FOOTER_H : 0;
  const body = Math.max(1, rowCount) * (m.subRowH + 2) + 14;
  return Math.max(116, Math.min(480, FLYOUT_HEADER_H + body + footer));
}

export default class UnifiedSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    if (options?.config) { this.config = new SidebarConfig(options, cx); return; }
    if (options?.details) { this.details = new AgentDetails(options.details, cx); return; }
    if (options?.fork) { this.fork = new ForkRunner(options.fork, cx); return; }
    if (options?.tree) { this.tree = new ForkTree(options.tree, cx); return; }
    const persist = !checking();
    if (options?.flyout) {
      this.flyout = options;
      this.agents = new AgentList(cx, persist);
      this.scroll = ScrollHandle.new();
      this.focus = cx.focus_handle();
      this.focus.focus();
      return;
    }
    this.part = options?.part ?? "unified";
    this.liveWidth = null;
    this.liveHeight = null;
    this.leftPressed = false;
    this.snapTimer = null;
    this.lastSnappedFrom = null;
    this.lastExpandedWidth = null;
    this.observedWidth = null;
    if (this.part === "unified" || this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.agents = new AgentList(cx, persist);
      this.scroll = ScrollHandle.new();
      this.spotlightScroll = ScrollHandle.new();
    }
    if (this.part === "unified" && !checking()) {
      cx.spawn(async cx => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "font-size") {
            openSidebarConfig("dialog");
            cx.notify();
          }
        }
      });
    }
  }

  button(t, id, glyph, label, action, m = null, glyphOverride = null) {
    const size = m ? Math.max(22, Math.round(26 * m.scale)) : RAIL.btnSize;
    const glyphSize = glyphOverride ?? m?.icon ?? RAIL.icon;
    return h_flex().id(id).size(size).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, glyphSize));
  }

  search(t, mac, width, m) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(m.searchH).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(Math.max(13, m.icon + 1)).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(m.search).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(m.hint).child(hint)));
  }

  trackWidth(el, id, trackHeight = false) {
    return el.id(id).on_size_change(({ width, height }, cx) => {
      const zoom = Number(settings()?.zoom) || 1;
      const logicalW = Math.round(width / zoom);
      const logicalH = Math.round(height / zoom);
      let changed = false;
      if (logicalW > 0 && logicalW !== this.liveWidth) {
        this.liveWidth = logicalW;
        changed = true;
      }
      if (trackHeight && logicalH > 0 && logicalH !== this.liveHeight) {
        this.liveHeight = logicalH;
        changed = true;
      }
      if (changed) cx.notify();
    });
  }

  clearSnapTimer() {
    if (!this.snapTimer) return;
    this.snapTimer.cancel();
    this.snapTimer = null;
  }

  scheduleSnap(cx, delayMs = 30) {
    if (checking() || this.leftPressed) return;
    this.clearSnapTimer();
    this.snapTimer = cx.timer.after(delayMs, () => {
      this.snapTimer = null;
      if (this.leftPressed) return;
      const sidebar = findNode(layout(), SIDEBAR.id);
      const cur = typeof this.liveWidth === "number" ? this.liveWidth : sidebar?.size?.px;
      const target = deadZoneSnapTarget(sidebar, cur);
      if (target === null) {
        this.lastSnappedFrom = null;
        return;
      }
      if (this.lastSnappedFrom === cur) return;
      this.lastSnappedFrom = cur;
      if (target === railWidth() && validExpanded(this.lastExpandedWidth)) {
        const key = sidebarWidthKey();
        if (shared(key) !== this.lastExpandedWidth) setShared(key, this.lastExpandedWidth);
      }
      resizeSidebar(target);
    });
  }

  observeSidebarWidth(node, width, cx) {
    if (width !== this.observedWidth) {
      this.observedWidth = width;
      if (this.lastSnappedFrom !== width) this.lastSnappedFrom = null;
    }
    if (validExpanded(width)) {
      this.lastExpandedWidth = width;
      this.clearSnapTimer();
      return;
    }
    if (deadZoneSnapTarget(node, width) === null) {
      this.clearSnapTimer();
      return;
    }
    if (!this.leftPressed && !this.snapTimer && this.lastSnappedFrom !== width) {
      this.scheduleSnap(cx, 150);
    }
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label, toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    const withSnap = el => this.trackWidth(el, "sidebar-top-bar")
      .on_window_mouse_move((e, cx) => {
        const down = e.pressed_button === "left";
        if (down) {
          this.leftPressed = true;
          this.clearSnapTimer();
        } else if (this.leftPressed) {
          this.leftPressed = false;
          this.lastSnappedFrom = null;
          this.scheduleSnap(cx, 30);
        }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        this.leftPressed = false;
        this.lastSnappedFrom = null;
        this.scheduleSnap(cx, 30);
      });

    if (narrow) {
      const rail = withSnap(h_flex().size_full().justify_center());
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    if (hasLights) return withSnap(h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle));
    return withSnap(h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width, CHROME_METRICS)).child(toggle));
  }

  heading(t, title, m, narrow = false) {
    return h_flex().h(narrow ? 28 : m.headH).flex_none().px(8).items_center().justify_between()
      .text_size(m.sub).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow, m) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "unified-side", kind: "popup", width: 220, height: 320,
      props: { menu: "machines" } });
    const { app, mode } = updates();
    const hasUpdate = Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading)));
    if (narrow) {
      const settingsBtn = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"), null, RAIL.footIcon)
        .w(RAIL.footBtnW).relative()
        .when(hasUpdate, el => el.child(div().absolute().top(3).right(2).size(5).rounded_full().bg(t.accent)));
      return this.trackWidth(h_flex().size_full().gap(2).items_center().justify_center(), "sidebar-foot-bar")
        .child(this.button(t, "sheet-machines", machine ? "server" : "monitor", label, openMachines, null, RAIL.footIcon).w(RAIL.footBtnW))
        .child(settingsBtn);
    }

    const fontBtn = h_flex().id("sheet-sidebar-config").size(26).flex_none().items_center().justify_center().rounded(7)
      .text_size(12).font_medium().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip(`Sidebar font size (${formatSidebarFontSize(m.base)}px)`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => openSidebarConfig("popup"))
      .child("Aa");
    const settingsBtn = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"), CHROME_METRICS)
      .relative().when(hasUpdate, el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    return this.trackWidth(h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border), "sidebar-foot-bar")
      .child(h_flex().id("sheet-machines").h(26).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(CHROME_METRICS.search).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", CHROME_METRICS.icon))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", CHROME_METRICS.smIcon + 1)))
      .child(h_flex().gap(2).flex_none().items_center().child(fontBtn).child(settingsBtn));
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spacesTitle(t, agentData, width) {
    return h_flex().min_w(0).gap(6).items_center()
      .child(div().min_w(0).truncate().child("Spaces"))
      .when(agentData.totalCount > 0 && width >= 175, el => el.child(
        div().flex_none().text_color(t.dim).opacity(0.75)
          .child(`· ${agentData.totalCount} ${agentData.totalCount === 1 ? "agent" : "agents"}`),
      ));
  }

  openSpaceFlyout(spaceId, at, agentData, m) {
    const kids = agentData.bySpace.get(spaceId) ?? [];
    const terms = agentData.terminalsBySpace?.get(spaceId) ?? [];
    if (!kids.length && !terms.length) return;
    const helperRows = kids.reduce((n, item) => n + (agentData.helpers.get(item.agent.address)?.length ?? 0), 0);
    const extra = agentData.extraRowsFor?.(spaceId) ?? 0;
    openOverlay({
      mod: "unified-side",
      kind: "popup",
      at,
      width: RAIL.flyoutW,
      height: flyoutHeight(kids.length + helperRows + extra + terms.length, m, true),
      props: { flyout: "space", space: spaceId },
    });
  }

  openSpotlightFlyout(at, agentData, m) {
    if (!agentData.spotlight.length) return;
    openOverlay({
      mod: "unified-side",
      kind: "popup",
      at,
      width: RAIL.flyoutW,
      height: flyoutHeight(agentData.spotlight.length, m, false),
      props: { flyout: "spotlight" },
    });
  }

  openOrphansFlyout(at, agentData, m) {
    if (!agentData.orphans.length) return;
    const helperRows = agentData.orphans.reduce((n, item) => n + (agentData.helpers.get(item.agent.address)?.length ?? 0), 0);
    const extra = agentData.extraRowsFor?.(null) ?? 0;
    openOverlay({
      mod: "unified-side",
      kind: "popup",
      at,
      width: RAIL.flyoutW,
      height: flyoutHeight(agentData.orphans.length + helperRows + extra, m, false),
      props: { flyout: "orphans" },
    });
  }

  renderFlyout(t, m) {
    const allSpaces = spaces();
    const agentData = this.agents.prepare(allSpaces);
    const close = () => {
      const id = props()?.overlay;
      if (id) closeOverlay(id);
    };

    let header = null;
    let bodyRows = [];
    let footer = null;

    if (this.flyout.flyout === "space") {
      const space = allSpaces.find(s => s.id === this.flyout.space);
      if (!space) {
        close();
        return div().size_full();
      }
      const colors = shared("space.colors") ?? {};
      const fill = markFill(t, colors[space.id]);
      const kids = agentData.bySpace.get(space.id) ?? [];
      const terms = agentData.terminalsBySpace?.get(space.id) ?? [];
      const helperCount = kids.reduce((n, item) => n + (agentData.helpers.get(item.agent.address)?.length ?? 0), 0);
      header = h_flex().h(FLYOUT_HEADER_H).px(12).gap(8).flex_none().items_center().border_b(1).border_color(t.border)
        .child(spaceBadge(space, t, fill, { active: true }))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(space.name))
        .when(Boolean(space.machine), el => el.child(div().flex_none().text_size(CHROME_METRICS.tiny).text_color(t.dim).child(space.machine)));
      bodyRows = (kids.length || terms.length)
        ? this.agents.treeRowsForItems(t, kids, agentData, m, 0, { onActivate: close, rootIndent: 10, spaceId: space.id })
        : [h_flex().px(12).py(10).text_size(m.sub).text_color(t.dim).child("No open terminals")];
      const countText = [
        kids.length ? `${kids.length} ${kids.length === 1 ? "agent" : "agents"}` : "",
        helperCount ? `${helperCount} ${helperCount === 1 ? "helper" : "helpers"}` : "",
        terms.length ? `${terms.length} ${terms.length === 1 ? "terminal" : "terminals"}` : "",
      ].filter(Boolean).join(" · ") || "Empty";
      footer = h_flex().h(FLYOUT_FOOTER_H).px(12).flex_none().items_center().justify_between().border_t(1).border_color(t.border)
        .text_size(CHROME_METRICS.hint).text_color(t.dim)
        .child(countText)
        .child(div().id("flyout-expand-sidebar").text_color(t.accent).font_medium().cursor_pointer()
          .hover(s => s.text_color(t.foreground))
          .on_click(() => { close(); toggleSidebar(); })
          .child("Expand sidebar"));
    } else if (this.flyout.flyout === "spotlight") {
      const hasBlocked = agentData.spotlight.some(x => x.state === "blocked");
      const hasPinned = agentData.spotlight.some(x => x.agent.pinned);
      const title = hasBlocked && hasPinned ? "Attention & Pinned" : hasBlocked ? "Needs you" : "Pinned";
      header = h_flex().h(FLYOUT_HEADER_H).px(12).gap(6).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_color(hasBlocked ? t.blocked : t.foreground).child(title))
        .child(div().text_size(CHROME_METRICS.sub).text_color(t.dim).child(String(agentData.spotlight.length)));
      bodyRows = agentData.spotlight.length
        ? this.agents.spotlightRows(t, agentData, m, close)
        : [h_flex().px(12).py(10).text_size(m.sub).text_color(t.dim).child("All clear")];
    } else {
      header = h_flex().h(FLYOUT_HEADER_H).px(12).gap(6).flex_none().items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_color(t.foreground).child("Other agents"))
        .child(div().text_size(CHROME_METRICS.sub).text_color(t.dim).child(String(agentData.orphans.length)));
      bodyRows = agentData.orphans.length
        ? this.agents.treeRowsForItems(t, agentData.orphans, agentData, m, 0, { onActivate: close, rootIndent: 10 })
        : [h_flex().px(12).py(10).text_size(m.sub).text_color(t.dim).child("No other agents")];
    }

    return v_flex().id("unified-rail-flyout").track_focus(this.focus)
      .size_full().min_h(0).bg(t.popover).text_size(CHROME_METRICS.base)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          close();
          cx.stop_propagation();
        }
      })
      .when(Boolean(header), el => el.child(header))
      .child(v_flex().id("flyout-scroll").text_size(m.base).flex_1().min_h(0).px(4).py(6)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .children(bodyRows))
      .when(Boolean(footer), el => el.child(footer));
  }

  unifiedList(t, narrow, mac, width, m) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const agentData = this.agents.prepare(allSpaces);
    const spaceRows = this.spaces.rows(t, narrow, allSpaces, this.agents, agentData, m, (spaceId, at) => {
      this.openSpaceFlyout(spaceId, at, agentData, m);
    }, width);
    const spotlight = narrow ? [] : this.agents.spotlightSection(t, agentData, m, width);
    const railSpot = narrow ? this.agents.railSpotlight(t, agentData, at => this.openSpotlightFlyout(at, agentData, m)) : [];
    const railOrphan = narrow ? this.agents.railOrphanButton(t, agentData, at => this.openOrphansFlyout(at, agentData, m)) : null;
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    const spotBudget = spotlight.length > 0 ? spotlightBudget(this.liveHeight, searchRow, m) : null;
    const spotNatural = spotlight.length > 0 ? spotlightHeight(agentData.spotlight.length, m) : 0;
    const spotBox = spotlight.length === 0 || spotBudget === 0
      ? null
      : spotBudget === null
        ? v_flex().id("sheet-spotlight").flex_none().h_auto().max_h("40%").px(8)
            .overflow_y_scrollbar().mode("hover").track_scroll(this.spotlightScroll)
            .children(spotlight)
        : spotNatural > spotBudget
          ? v_flex().id("sheet-spotlight").flex_none().h(spotBudget).px(8)
              .overflow_y_scrollbar().mode("hover").track_scroll(this.spotlightScroll)
              .children(spotlight)
          : v_flex().flex_none().px(8).children(spotlight);
    return this.trackWidth(v_flex().size_full().min_h(0).text_size(m.base), "sidebar-unified-root", true)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).mb(4).child(this.search(t, mac, width, m))))
      .when(Boolean(spotBox), el => el.child(spotBox))
      .when(narrow && railSpot.length > 0, el => el.child(
        v_flex().flex_none().gap(2).pt(2)
          .children(railSpot)
          .child(railDivider(t, 4)),
      ))
      .child(this.heading(t, narrow ? "" : this.spacesTitle(t, agentData, width), m, narrow).mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new"), narrow ? null : m)))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8).pb(6)
        .when(narrow, el => el.gap(2))
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows)
        .when(Boolean(railOrphan), el => el
          .child(railDivider(t, 5))
          .child(railOrphan)));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    if (this.config) return this.config.render(t);
    if (this.details) return this.details.render(t);
    if (this.fork) return this.fork.render(t);
    if (this.tree) return this.tree.render(t);
    const m = sidebarMetrics();
    if (this.flyout) return this.renderFlyout(t, m);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = this.liveWidth ?? node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") {
      rememberWidth(root, node);
      this.observeSidebarWidth(node, width, cx);
    }
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow, m);
      default: return this.spaces ? this.unifiedList(t, narrow, window()?.platform === "macos", width, m) : div().size_full();
    }
  }
}
