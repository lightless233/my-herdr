// Break the focused split terminal pane out into its own tab in the same space,
// keeping the live process and scrollback intact via terminal.park -> terminal.keep.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, closeOverlay, focused, notify, panes, props, run, spaces, theme } from "herdr";

const TIMEOUT_MS = 5000;

export default class PaneToTab extends View {
  init(_props, cx) {
    this.stage = "idle";
    this.terminal = null;
    this.paneName = null;
    this.spaceId = null;
    this.startedAt = 0;

    if (checking()) return;

    const f = focused();
    const all = panes();
    const p = f?.pane ? all.find((x) => x.pane === f.pane) : all.find((x) => x.focused);

    if (!p || !p.terminal) {
      notify({
        title: "Cannot move to new tab",
        body: "Focus a terminal pane first.",
        level: "info",
        timeout: 3000,
      });
      this.stage = "done";
      cx.timer.after(0, () => this.closeSelf());
      return;
    }

    if (all.filter((x) => x.tab === p.tab).length < 2) {
      notify({
        title: "Pane is already in its own tab",
        level: "info",
        timeout: 2500,
      });
      this.stage = "done";
      cx.timer.after(0, () => this.closeSelf());
      return;
    }

    this.terminal = p.terminal;
    this.paneName = p.name || null;
    this.spaceId = f?.space ?? spaces().find((s) => s.tabs.some((t) => t.id === p.tab))?.id ?? null;
    this.startedAt = Date.now();
    this.stage = "parking";

    run("terminal.park", { terminal: this.terminal });
    cx.timer.every(50, (cx) => {
      this.advance();
      cx.notify();
    });
  }

  closeSelf() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  advance() {
    if (this.stage === "done" || this.stage === "idle") return;

    const all = panes();
    const match = all.find((x) => x.terminal === this.terminal);

    if (this.stage === "parking") {
      if (!match) {
        this.stage = "keeping";
        const activeSpace = spaces().find((s) => s.active);
        if (this.spaceId && activeSpace?.id !== this.spaceId) {
          run("space.select", { id: this.spaceId });
        }
        run("terminal.keep", { terminal: this.terminal, place: "tab" });
        return;
      }
      if (Date.now() - this.startedAt > TIMEOUT_MS) {
        this.stage = "done";
        notify({
          title: "Move pane timed out",
          body: `${this.terminal} is still in its original pane.`,
          level: "error",
          timeout: 4000,
        });
        this.closeSelf();
      }
      return;
    }

    if (this.stage === "keeping") {
      if (match) {
        this.stage = "done";
        if (this.paneName) {
          run("tab.rename", { id: match.tab, name: this.paneName });
        }
        this.closeSelf();
        return;
      }
      if (Date.now() - this.startedAt > TIMEOUT_MS) {
        this.stage = "done";
        notify({
          title: "Pane parked but re-attach timed out",
          body: `Terminal ${this.terminal} is still running in the background.`,
          level: "warning",
          timeout: 6000,
          action: { name: "terminal.keep", args: { terminal: this.terminal, place: "tab" } },
        });
        this.closeSelf();
      }
    }
  }

  render() {
    if (!checking()) this.advance();
    const t = theme();
    const text = this.terminal ? `Moving ${this.terminal} to new tab…` : "Moving pane to new tab…";
    return h_flex()
      .id("pane-to-tab")
      .size_full()
      .px(12)
      .items_center()
      .bg(t.popover)
      .text_size(12.5)
      .text_color(t.foreground)
      .child(div().truncate().child(text));
  }
}
