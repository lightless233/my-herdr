import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { checking, keys, layout, openOverlay, props, run, spaces, theme, updates, window } from "herdr";
import { AgentList } from "./agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, sidebarMetrics, rememberWidth, toggleSidebar } from "./sidebar.js";

export default class UnifiedSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    this.part = options?.part ?? "unified";
    const persist = !checking();
    if (this.part === "unified" || this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.agents = new AgentList(cx, persist);
      this.scroll = ScrollHandle.new();
    }
  }

  button(t, id, glyph, label, action, m = null) {
    const size = m ? Math.max(22, Math.round(26 * m.scale)) : 26;
    const glyphSize = m?.icon ?? 15;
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

  top(t, narrow, mac, width, m) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label, toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width, m)).child(toggle);
  }

  heading(t, title, m) {
    return h_flex().h(m.headH).flex_none().px(8).items_center().justify_between()
      .text_size(m.sub).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow, m) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = () => openOverlay({ mod: "unified-side", kind: "popup", width: 220, height: 320,
      props: { menu: "machines" } });
    const { app, mode } = updates();
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", machine ? "server" : "monitor", label, openMachines).w(22))
      .child(settings.w(22));

    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(m.search).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().on_click(openMachines)
        .child(icon(machine ? "server" : "monitor", m.icon))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", m.smIcon + 1)))
      .child(settings);
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spacesTitle(t, agentData) {
    return h_flex().gap(6).items_center()
      .child("Spaces")
      .when(agentData.totalCount > 0, el => el.child(div().text_color(t.dim).opacity(0.75).child(`· ${agentData.totalCount} ${agentData.totalCount === 1 ? "agent" : "agents"}`)));
  }

  unifiedList(t, narrow, mac, width, m) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const agentData = this.agents.prepare(allSpaces);
    const spaceRows = this.spaces.rows(t, narrow, allSpaces, this.agents, agentData, m);
    const spotlight = narrow ? [] : this.agents.spotlightSection(t, agentData, m);
    const railAgents = narrow ? this.agents.railRows(t, agentData, m) : [];
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(m.base)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).mb(4).child(this.search(t, mac, width, m))))
      .when(spotlight.length > 0, el => el.child(v_flex().flex_none().px(8).children(spotlight)))
      .child(this.heading(t, narrow ? "" : this.spacesTitle(t, agentData), m).mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new"), m)))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8).pb(6)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows)
        .when(narrow && railAgents.length > 0, el => el
          .child(div().mx(10).my(6).h(1).flex_none().bg(t.border))
          .children(railAgents)))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    const m = sidebarMetrics();
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width, m);
      case "foot": return this.footer(t, narrow, m);
      default: return this.spaces ? this.unifiedList(t, narrow, window()?.platform === "macos", width, m) : div().size_full();
    }
  }
}
