import { layout, layoutOptions, run, setShared, settings, shared, window } from "herdr";

export const SIDEBAR = { id: "sidebar" };
export const DEFAULT_SIDEBAR_WIDTH = 280;
export const MIN_EXPANDED_WIDTH = 150;
export const SIDEBAR_FONT_SIZE_KEY = "sidebar.font_size";
export const DEFAULT_SIDEBAR_FONT_SIZE = 13;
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

export function parseSidebarFontSize(value) {
  if (typeof value === "string") {
    value = value.trim();
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return null;
    value = Number(value);
  }
  return Number.isFinite(value) && value > 0 && Number.isFinite((value / DEFAULT_SIDEBAR_FONT_SIZE) * 30)
    ? value : null;
}

export function formatSidebarFontSize(value) {
  return String(value);
}

export function stepSidebarFontSize(current, action) {
  const base = parseSidebarFontSize(current) ?? DEFAULT_SIDEBAR_FONT_SIZE;
  const increment = action === "increment";
  if (!increment && base <= 1) return base > 0.5 ? 0.5 : base;
  const next = Number((increment ? base + 1 : base - 1).toPrecision(12));
  return parseSidebarFontSize(next) ?? base;
}

export function sidebarFontSize() {
  return parseSidebarFontSize(shared(SIDEBAR_FONT_SIZE_KEY)) ?? DEFAULT_SIDEBAR_FONT_SIZE;
}

export function setSidebarFontSize(value) {
  if (value == null) {
    if (shared(SIDEBAR_FONT_SIZE_KEY) != null) setShared(SIDEBAR_FONT_SIZE_KEY, null);
    return null;
  }
  const parsed = parseSidebarFontSize(value);
  if (parsed === null) return null;
  if (parsed !== shared(SIDEBAR_FONT_SIZE_KEY)) setShared(SIDEBAR_FONT_SIZE_KEY, parsed);
  return parsed;
}

export function sidebarMetrics(baseOverride = null) {
  const base = baseOverride ?? sidebarFontSize();
  const scale = base / DEFAULT_SIDEBAR_FONT_SIZE;
  const px = n => Math.max(1, Math.round(n * scale));
  const fs = n => Math.max(1, Math.round(n * scale * 2) / 2);
  return {
    base,
    scale,
    sub: fs(11.5),
    search: fs(12.5),
    badge: fs(10.5),
    hint: fs(11),
    tiny: fs(10),
    chevronSlot: px(16),
    addBtnSize: px(20),
    slotW: px(14),
    rowH: px(30),
    treeRowH: px(28),
    subRowH: px(27),
    helperRowH: px(24),
    headH: px(28),
    searchH: px(28),
    icon: px(15),
    subIcon: px(14),
    smIcon: px(12),
    chevron: px(11),
    dot: px(9),
    letterBox: px(18),
  };
}

export const CHROME_METRICS = sidebarMetrics(DEFAULT_SIDEBAR_FONT_SIZE);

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
