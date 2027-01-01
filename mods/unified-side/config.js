import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, NumberInput } from "gpui-base";
import { closeOverlay, openOverlay, props, shared } from "herdr";
import {
  DEFAULT_SIDEBAR_FONT_SIZE,
  SIDEBAR_FONT_SIZE_KEY,
  formatSidebarFontSize,
  parseSidebarFontSize,
  setSidebarFontSize,
  sidebarFontSize,
  stepSidebarFontSize,
} from "./sidebar.js";

export function openSidebarConfig(kind = "popup") {
  openOverlay({
    mod: "unified-side",
    kind,
    width: 264,
    props: { config: "sidebar-font" },
  });
}

export class SidebarConfig {
  constructor(_options, _cx) {
    this.error = null;
    this.input = InputState.new({
      value: formatSidebarFontSize(sidebarFontSize()),
      placeholder: String(DEFAULT_SIDEBAR_FONT_SIZE),
    });
    this.input.set_step(1);
    this.input.set_min(null);
    this.input.set_max(null);
    this.input.on("change", (_e, cx) => {
      if (this.error) {
        this.error = null;
        cx.notify();
      }
    });
    this.input.on("submit", (_e, cx) => {
      this.apply(cx);
    });
    this.input.on("blur", (_e, cx) => {
      this.applyIfValid(cx);
    });
    this.input.focus();
  }

  apply(cx) {
    if (!this.applyIfValid(cx)) {
      this.error = "Enter a positive number";
      cx.notify();
    }
  }

  applyIfValid(cx) {
    const value = this.input.value();
    if (value === formatSidebarFontSize(sidebarFontSize()) && !this.error) return true;
    return this.save(value, cx);
  }

  step(action, cx) {
    const cur = parseSidebarFontSize(this.input.value()) ?? sidebarFontSize();
    this.save(stepSidebarFontSize(cur, action), cx);
  }

  save(value, cx) {
    const saved = setSidebarFontSize(value);
    if (saved === null) return false;
    this.input.set_value(formatSidebarFontSize(saved));
    this.error = null;
    cx.notify();
    return true;
  }

  reset(cx) {
    setSidebarFontSize(null);
    this.input.set_value(formatSidebarFontSize(sidebarFontSize()));
    this.error = null;
    cx.notify();
  }

  render(t) {
    const hasCustom = shared(SIDEBAR_FONT_SIZE_KEY) != null;
    const stepBtn = (label, glyph, edge) => h_flex()
      .w(28).h_full().items_center().justify_center().cursor_pointer()
      .text_size(15).text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label)
      .when(edge === "left", el => el.mr(6).border_r(1).border_color(t.border))
      .when(edge === "right", el => el.ml(6).border_l(1).border_color(t.border))
      .child(glyph);

    return v_flex()
      .id("sidebar-font-config")
      .w_full().p(12).gap(10)
      .bg(t.popover).text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          const id = props()?.overlay;
          if (id) closeOverlay(id);
          cx.stop_propagation();
        }
      })
      .child(h_flex().w_full().items_center().justify_between().gap(8)
        .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("Sidebar font size (px)"))
        .when(hasCustom, el => el.child(
          div().id("sidebar-font-reset").px(4).py(1).rounded(4).cursor_pointer()
            .text_size(11.5).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.reset(cx))
            .child("Reset"),
        )))
      .child(h_flex().w_full().gap(8).items_center()
        .child(NumberInput.new(this.input)
          .flex_1().min_w(0).h(30).rounded(7)
          .border_1().border_color(this.error ? t.blocked : t.border)
          .bg(t.raised).overflow_hidden()
          .text_size(13).text_color(t.foreground)
          .accessibility_label("Sidebar font size in pixels")
          .on_step((action, cx) => this.step(action, cx))
          .decrement_button(stepBtn("Decrease sidebar font size", "\u2212", "left"))
          .increment_button(stepBtn("Increase sidebar font size", "+", "right")))
        .child(h_flex().id("sidebar-font-apply").h(30).px(10).flex_none()
          .items_center().justify_center().rounded(7).cursor_pointer()
          .bg(t.solid).text_color(t.solid_foreground)
          .text_size(12).font_medium()
          .hover(s => s.opacity(0.88))
          .on_click((_e, cx) => this.apply(cx))
          .child("Apply")))
      .when(Boolean(this.error), el => el.child(
        div().text_size(11.5).text_color(t.blocked).child(this.error),
      ));
  }
}
