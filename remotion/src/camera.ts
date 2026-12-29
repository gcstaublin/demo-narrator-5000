/**
 * Plans the camera for meta.zoom: which part of the page is in view at each
 * moment. Kept free of Remotion so that it can be tested directly.
 */

/** A part of the recorded page, in its own (viewport) pixels. */
export type Rect = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };

/**
 * Something to look at. The camera is on it from arriveSec to leaveSec, or to
 * minLeaveSec if it's needed elsewhere. `page` counts the pages shown so far.
 * Without a box, it's a moment that has to be seen on the full page.
 */
type Shot = { arriveSec: number; minLeaveSec: number; leaveSec: number; box: Rect | null; page: number; isField: boolean };
/** Shots that share one unmoving view. */
type Group = Shot & { box: Rect; lastArriveSec: number; view: Rect; out?: { startSec: number; endSec: number } };
type Move = { startSec: number; endSec: number; from: Rect; to: Rect };

// All tuned by feel. How long the camera takes to get anywhere.
const TRAVEL_SEC = 0.9;
// How long it stays after a click, before pulling back to show the result,
// and the least it can stay if something else needs it.
const CLICK_HOLD_SEC = 1;
const MIN_HOLD_SEC = 0.5;
// The same when the click opened another page, where that spot means nothing.
// Only for when the page faded in, so the moment it appeared wasn't found.
const PAGE_CHANGE_HOLD_SEC = 0.3;
// Between two targets the camera always pulls back to the full page, for at
// least this long.
const MIN_FULL_VIEW_SEC = 0.4;
// But if the next target is in view already, or is another field of the same
// form, it stays put unless the full page would be up for this long.
const WORTHWHILE_FULL_VIEW_SEC = 1.5;
// Fields count as the same form if one view fits them at this zoom or more.
const MIN_FORM_ZOOM = 1.15;
// A pull-back with too little time is hurried, to no less than this. Targets
// even closer together share one view.
const HURRIED_TRAVEL_SEC = 0.4;
// How long it stays on a target before a hurried pull-back.
const SETTLE_SEC = 0.3;
// How long a new page is shown in full before zooming in on anything.
const FIRST_LOOK_SEC = 1;
// Added to pauses, so that a rounding error can't leave one too short.
const PAUSE_MARGIN_SEC = 0.05;
// The most of the view a target may fill, so big ones are zoomed into less.
const MAX_FILL = 0.7;

const easeInOutCubic = (p: number) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

/** The view that shows `box` at up to `level` times its size, never reaching past the page's edge. */
function frameOn(box: Rect, level: number, page: Size): Rect {
  const zoom = clamp(
    Math.min(level, (page.width * MAX_FILL) / box.width, (page.height * MAX_FILL) / box.height),
    1,
    level
  );
  const width = page.width / zoom;
  const height = page.height / zoom;
  return {
    x: clamp(box.x + box.width / 2 - width / 2, 0, page.width - width),
    y: clamp(box.y + box.height / 2 - height / 2, 0, page.height - height),
    width,
    height,
  };
}

/** What each step gives the camera to look at, from what capture.ts recorded. */
function shotsFor(steps: any[], endSec: number): { shots: Shot[]; pageStarts: number[] } {
  const shots: Shot[] = [];
  // When each page appeared; a shot's `page` is its place in this list.
  const pageStarts = [0];
  steps.forEach((s, i) => {
    // A step's own target is on the page it leaves, but a zoomBox is measured
    // once the step is done, on the page it led to.
    const oldPage = pageStarts.length - 1;
    if (typeof s.newViewSec === "number") pageStarts.push(s.newViewSec);
    // Without any pause capture.ts made for the camera before the next step.
    const stepEndSec = s.endSec ?? steps[i + 1]?.actualStartSec ?? endSec;
    const actSec = s.cursorSec ?? s.actualStartSec ?? s.startSec;
    if ((s.zoom === false && !(s.pageChanged && typeof s.cursorX !== "number")) || s.zoomBox) {
      // The step itself is seen on the full page.
      const doneSec = s.zoomBox || s.cursorAction === "click" ? actSec + MIN_HOLD_SEC : Math.max(actSec + MIN_HOLD_SEC, stepEndSec);
      shots.push({ arriveSec: actSec, minLeaveSec: doneSec, leaveSec: doneSec, box: null, page: oldPage, isField: false });
    }
    if (s.zoom === false) return;
    if (s.zoomBox) {
      // Can't be anticipated: it may only have appeared at this moment.
      const arriveSec = Math.max(s.zoomSec, actSec + MIN_HOLD_SEC) + TRAVEL_SEC;
      const leaveSec = Math.max(arriveSec + CLICK_HOLD_SEC, stepEndSec);
      shots.push({ arriveSec, minLeaveSec: leaveSec, leaveSec, box: s.zoomBox, page: pageStarts.length - 1, isField: false });
    } else if (typeof s.cursorX === "number" && typeof s.cursorY === "number") {
      const arriveSec = actSec;
      const isClick = s.cursorAction === "click";
      const minLeaveSec = isClick ? arriveSec + MIN_HOLD_SEC : Math.max(arriveSec + MIN_HOLD_SEC, stepEndSec);
      // Absent from recordings made before these were measured.
      const width = s.cursorWidth ?? 0;
      const height = s.cursorHeight ?? 0;
      shots.push({
        arriveSec,
        minLeaveSec,
        leaveSec: isClick ? arriveSec + (s.pageChanged ? PAGE_CHANGE_HOLD_SEC : CLICK_HOLD_SEC) : minLeaveSec,
        box: { x: s.cursorX - width / 2, y: s.cursorY - height / 2, width, height },
        page: oldPage,
        isField: s.cursorAction === "fill" || s.cursorAction === "select",
      });
    }
  });
  return {
    pageStarts,
    shots: shots
      .map((shot) => ({
        ...shot,
        // The first page is empty until something loads, so has no first look.
        arriveSec: shot.page && shot.box ? Math.max(shot.arriveSec, pageStarts[shot.page] + FIRST_LOOK_SEC + TRAVEL_SEC) : shot.arriveSec,
        leaveSec: Math.min(shot.leaveSec, pageStarts[shot.page + 1] ?? Infinity),
      }))
      // Not worth going to if the first look leaves too little time for it.
      .filter((shot, i) => shot.arriveSec === shots[i].arriveSec || shot.leaveSec - shot.arriveSec >= SETTLE_SEC)
      .sort((a, b) => a.page - b.page || a.arriveSec - b.arriveSec),
  };
}

/** Whether `shot` comes too soon after the last one to do anything but fit both in one view. */
const isTooSoon = (group: Group, shot: Shot) => shot.arriveSec - group.lastArriveSec < SETTLE_SEC + HURRIED_TRAVEL_SEC;

/** Whether the camera can stay where it is for `shot` instead of pulling back first. */
function sharesView(group: Group, shot: Shot, level: number, size: Size): boolean {
  if (!shot.box || shot.arriveSec - group.leaveSec >= 2 * TRAVEL_SEC + WORTHWHILE_FULL_VIEW_SEC) return false;
  if (contains(group.view, shot.box)) return true;
  const together = frameOn(union(group.box, shot.box), level, size);
  return group.isField && shot.isField && size.width / together.width >= Math.min(level, MIN_FORM_ZOOM);
}

const isFull = (view: Rect, size: Size) => view.width > size.width - 0.01;

/** Sorts shots into views. Those there's no time to get to are given the full page. */
function groupShots(shots: Shot[], level: number, size: Size): Group[] {
  const full: Rect = { x: 0, y: 0, ...size };
  const groups: Group[] = [];
  for (const shot of shots) {
    const box = shot.box ?? full;
    const own: Group = { ...shot, box, lastArriveSec: shot.arriveSec, view: frameOn(box, level, size) };
    const group = groups.at(-1);
    if (!group || group.page !== shot.page) {
      groups.push(own);
      continue;
    }
    const wasFull = isFull(group.view, size);
    if (wasFull && !isFull(own.view, size) && group.minLeaveSec <= shot.arriveSec - TRAVEL_SEC) {
      groups.push(own);
    } else if (wasFull || isTooSoon(group, shot) || sharesView(group, shot, level, size)) {
      if (!contains(group.view, box) || (group.isField && shot.isField)) {
        group.box = union(group.box, box);
        group.view = frameOn(group.box, level, size);
      }
      group.lastArriveSec = shot.arriveSec;
      group.minLeaveSec = Math.max(group.minLeaveSec, shot.minLeaveSec);
      group.leaveSec = Math.max(group.leaveSec, shot.leaveSec);
    } else {
      const latestLeaveSec = shot.arriveSec - 2 * TRAVEL_SEC - MIN_FULL_VIEW_SEC;
      if (!isFull(own.view, size) && group.minLeaveSec <= latestLeaveSec) {
        group.leaveSec = Math.min(group.leaveSec, latestLeaveSec);
        groups.push(own);
      } else {
        // Pulls back in time for this one, which is seen on the full page.
        const startSec = Math.max(group.lastArriveSec + SETTLE_SEC, Math.min(group.leaveSec, shot.arriveSec - TRAVEL_SEC));
        group.out = { startSec, endSec: Math.max(Math.min(shot.arriveSec, startSec + TRAVEL_SEC), startSec + HURRIED_TRAVEL_SEC) };
        groups.push({ ...own, box: full, view: full, minLeaveSec: Math.max(shot.minLeaveSec, group.out.endSec + MIN_FULL_VIEW_SEC) });
      }
    }
  }
  return groups;
}

/**
 * How long a recording should wait before acting on its next target, `next`,
 * so that the camera can pull back and zoom in on it. `steps` are timing.json's
 * up to then, and `next` is what would be recorded if it acted right away.
 */
export function pauseForCamera(steps: any[], next: any, level: number, size: Size): number {
  if (level <= 1) return 0;
  // When pages appeared isn't known yet, but only their order matters here.
  const soFar = steps.map((s) => (s.pageChanged ? { ...s, newViewSec: s.cursorSec ?? s.actualStartSec } : s));
  const nowSec = next.cursorSec ?? next.actualStartSec;
  const last = groupShots(shotsFor(soFar, nowSec).shots, level, size).at(-1);
  const { shots, pageStarts } = shotsFor([...soFar, next], nowSec);
  const shot = shots.find((s) => s.arriveSec === nowSec && s.page === pageStarts.length - 1);
  if (!last || !shot || last.page !== shot.page || sharesView(last, shot, level, size)) return 0;
  const isOut = isFull(last.view, size);
  const staysOut = !shot.box || isFull(frameOn(shot.box, level, size), size);
  if (isOut && staysOut) return 0;
  const travelSec = isOut || staysOut ? TRAVEL_SEC : 2 * TRAVEL_SEC + MIN_FULL_VIEW_SEC;
  return Math.max(0, last.minLeaveSec + travelSec + PAUSE_MARGIN_SEC - nowSec);
}

/**
 * The view over time for a recording of `size` lasting `endSec`. `steps` are
 * timing.json's; one with `zoom: false` is seen on the full page. `level` is
 * how far to zoom in at most, where 1 means not at all.
 */
export function planCamera(steps: any[], level: number, size: Size, endSec: number): (sec: number) => Rect {
  const full: Rect = { x: 0, y: 0, ...size };
  const moves: Move[] = [];
  const { shots, pageStarts } = level > 1 ? shotsFor(steps, endSec) : { shots: [], pageStarts: [0] };
  const groups = groupShots(shots, level, size);

  let view = full;
  const moveTo = (to: Rect, startSec: number, endSec: number) => {
    if (to.x === view.x && to.y === view.y && to.width === view.width) return;
    moves.push({ startSec, endSec, from: view, to });
    view = to;
  };
  groups.forEach((group, i) => {
    moveTo(group.view, Math.max(0, group.arriveSec - TRAVEL_SEC), group.arriveSec);
    const pageEndSec = pageStarts[group.page + 1];
    const more = groups[i + 1]?.page === group.page;
    const out = group.out ?? { startSec: group.leaveSec, endSec: group.leaveSec + TRAVEL_SEC };
    // Not worth starting if the page or the video ends first.
    if (more || group.out || out.endSec <= (pageEndSec ?? endSec)) moveTo(full, out.startSec, out.endSec);
    // A new page starts in full, at once: the camera's own jump can't be seen
    // when the whole picture changes on the same frame.
    if (!more && pageEndSec !== undefined) {
      view = moves.length ? moves[moves.length - 1].to : full;
      moves.push({ startSec: pageEndSec, endSec: pageEndSec, from: view, to: full });
      view = full;
    }
  });

  return (sec) => {
    const move = moves.filter((m) => m.startSec <= sec).at(-1);
    if (!move) return full;
    // Both ends are within the page, so everything between them is too.
    const done = move.endSec > move.startSec ? (sec - move.startSec) / (move.endSec - move.startSec) : 1;
    const p = easeInOutCubic(clamp(done, 0, 1));
    const mix = (key: keyof Rect) => move.from[key] + (move.to[key] - move.from[key]) * p;
    return { x: mix("x"), y: mix("y"), width: mix("width"), height: mix("height") };
  };
}
