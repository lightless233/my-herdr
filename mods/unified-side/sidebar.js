import { layout, layoutOptions, run, setShared, settings, shared, window } from "herdr";

export const SIDEBAR = { id: "sidebar" };
export const DEFAULT_SIDEBAR_WIDTH = 280;
export const MIN_EXPANDED_WIDTH = 150;
export const railWidth = () => window()?.platform === "macos" ? 76 : 44;
export const collapseThreshold = () => window()?.platform === "macos" ? 110 : 85;
export const expanded = width => typeof width === "number" && width >= collapseThreshold();
export const validExpanded = width => typeof width === "number" && width >= MIN_EXPANDED_WIDTH;
export const sidebarMode = () => layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
export const sidebarWidthKey = (name = shared("layout")) => JSON.stringify(["sidebar.width", name]);
export const resizeSidebar = px => run("layout.resize", { ...SIDEBAR, px });

export function deadZoneSnapForWidth(width, hidden = false) {
  if (hidden || typeof width !== "number") return null;
  const rail = railWidth();
  if (width >= MIN_EXPANDED_WIDTH || width === rail) return null;
  return expanded(width) ? MIN_EXPANDED_WIDTH : rail;
}

export function deadZoneSnapTarget(sidebar, liveWidth = null) {
  if (!sidebar || sidebar.hidden) return null;
  const width = typeof liveWidth === "number" ? liveWidth : sidebar.size?.px;
  return deadZoneSnapForWidth(width, Boolean(sidebar.hidden));
}

// Fixed compact geometry for the collapsed rail (independent of sidebar_font_size).
export const RAIL = {
  slotW: 44,
  cellW: 32,
  cellH: 34,
  btnSize: 26,
  icon: 15,
  footBtnW: 20,
  footIcon: 14,
  spaceDot: 13,
  letterBox: 19,
  letterFont: 10.5,
  badgeSize: 13,
  badgeFont: 9,
  dotSize: 8,
  spinSize: 11,
  countH: 11,
  countFont: 8.5,
  maxSpotlight: 3,
  flyoutW: 296,
};

export function railFlyoutAt(event) {
  const b = event?.bounds;
  if (!b) return "pointer";
  const zoom = Number(settings()?.zoom) || 1;
  return { x: Math.round(b.x + b.width + 8 * zoom), y: Math.round(b.y) };
}

export function sidebarMetrics() {
  const raw = Number(layoutOptions().sidebar_font_size);
  const base = Number.isFinite(raw) && raw >= 10 && raw <= 18 ? raw : 13;
  const scale = base / 13;
  const px = (n, min = 1) => Math.max(min, Math.round(n * scale));
  const fs = (n, min = 8.5) => Math.max(min, Math.round(n * scale * 2) / 2);
  return {
    base,
    scale,
    sub: fs(11.5, 9.5),
    search: fs(12.5, 10),
    badge: fs(10.5, 9),
    hint: fs(11, 9),
    tiny: fs(10, 8.5),
    rowH: px(30, 24),
    treeRowH: px(28, 22),
    subRowH: px(27, 22),
    helperRowH: px(24, 20),
    headH: px(28, 22),
    searchH: px(28, 24),
    icon: px(15, 12),
    subIcon: px(14, 11),
    smIcon: px(12, 10),
    chevron: px(11, 9),
    dot: px(9, 7),
    letterBox: px(18, 15),
  };
}
// A hidden sidebar leaves the sheet at the window's edge, so a margin takes its place.
// Both changes go out together: one resize for the terminals, not two.
const MARGIN = { id: "sheet-left-margin" };
export const hideSidebar = () => { run("layout.hide", SIDEBAR); run("layout.show", MARGIN); };
export const showSidebar = () => { run("layout.show", SIDEBAR); run("layout.hide", MARGIN); };

export function rememberWidth(root, sidebar) {
  if (!sidebar || (!sidebar.hidden && validExpanded(sidebar.size?.px))) return;
  const key = sidebarWidthKey();
  if (validExpanded(shared(key))) return;
  const source = root?.cloned_from?.name;
  const inherited = [
    sidebar.size?.px,
    source ? shared(sidebarWidthKey(source)) : null,
    shared("sidebar.width"),
  ].find(validExpanded);
  if (inherited !== undefined) setShared(key, inherited);
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function toggleSidebar() {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  if (sidebar.hidden || !expanded(width)) {
    rememberWidth(root, sidebar);
    const remembered = shared(sidebarWidthKey());
    resizeSidebar(validExpanded(width) ? width : validExpanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    if (sidebar.hidden) showSidebar();
    return;
  }
  if (validExpanded(width)) setShared(sidebarWidthKey(), width);
  if (sidebarMode() === "hide") hideSidebar();
  else resizeSidebar(railWidth());
}
