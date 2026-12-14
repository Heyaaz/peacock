import './smoke-isolation.mjs'
import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

const failAfter = setTimeout(() => {
  console.error('Inspector open smoke timed out')
  app.exit(1)
}, 90_000)

const SEEDED_ITEMS = 1200
const ESTIMATED_ROW_PX = 140

const probe = `(async (seeded, ESTIMATED_ROW_PX) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80 && !document.querySelector('.session-row'); i += 1) await wait(100);
  const row = document.querySelector('.session-row');
  if (!row) return { error: 'no session rows' };
  row.click();
  for (let i = 0; i < 80 && !document.querySelector('.transcript-column'); i += 1) await wait(100);
  const column = document.querySelector('.transcript-column');
  if (!column) return { error: 'transcript never rendered' };
  for (let i = 0; i < 80 && column.getBoundingClientRect().width < 100; i += 1) await wait(50);
  // The previously selected session's transcript is still mounted when the click lands and is
  // replaced once the clicked session's page loads; measuring that detached element reads
  // as a zero-size viewport.
  for (let i = 0; i < 80 && !document.querySelector('.transcript-entry[id^="transcript-seeded-"]'); i += 1) await wait(50);

  const transcript = document.querySelector('.transcript');
  // The inspector is one entry of the list of panels: the header's panel button opens the list,
  // and the session info entry (data-session-info) opens the inspector in its place.
  const toggle = document.querySelector('[data-panel-toggle]');
  if (!toggle) return { error: 'panel button not found' };
  if (!document.querySelector('.inspector')) {
    if (!document.querySelector('.panel-launcher')) toggle.click();
    for (let i = 0; i < 80 && !document.querySelector('.panel-launcher [data-session-info]'); i += 1) await wait(25);
    const entry = document.querySelector('.panel-launcher [data-session-info]');
    if (!entry) return { error: 'session info entry not found in the panel list' };
    entry.click();
    for (let i = 0; i < 80 && !document.querySelector('.inspector'); i += 1) await wait(25);
  }
  const panel = document.querySelector('.inspector');
  if (!panel) return { error: 'inspector never rendered' };
  await wait(600);

  const slots = [...document.querySelectorAll('.transcript-slot')];
  if (slots.length === 0) return { error: 'no virtualized slots found' };
  const panelBox = panel.getBoundingClientRect();

  let visibleRows = 0;
  let overlappingRows = 0;
  let worstOverlapPx = 0;
  for (const slot of slots) {
    const box = slot.getBoundingClientRect();
    if (box.bottom < 0 || box.top > window.innerHeight || box.width === 0) continue;
    visibleRows += 1;
    const overlap = Math.min(box.right, panelBox.right) - Math.max(box.left, panelBox.left);
    if (overlap > 0) {
      overlappingRows += 1;
      worstOverlapPx = Math.max(worstOverlapPx, Math.round(overlap));
    }
  }

  const bodyBox = document.querySelector('.workspace-body').getBoundingClientRect();
  // Re-query: resizing between passes can leave the earlier reference detached, which
  // reports a zero-width box and would let the overlap checks pass on nothing.
  const liveColumn = document.querySelector('.transcript-column');
  const columnBox = liveColumn.getBoundingClientRect();
  const bg = window.getComputedStyle(panel).backgroundColor;
  const gap = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;

  // Scroll away and come back: rows above unmount, so the scroll height is an estimate
  // and returning used to land hundreds of pixels short, leaving a blank band under the
  // newest message with the 최신 내용으로 button stuck on screen.
  transcript.scrollTop = transcript.scrollHeight * 0.3;
  await wait(500);
  transcript.scrollTop = transcript.scrollHeight;
  await wait(1600);
  const gapAfterReturn =
    transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight;
  const followButtonAfterReturn = [...document.querySelectorAll('button')].some((b) =>
    (b.textContent || '').includes('최신 내용으로'),
  );

  // Blank space below the last painted pixel, which is what a gap actually looks like.
  const viewport = transcript.getBoundingClientRect();
  let deepestPainted = -1e9;
  for (const slot of document.querySelectorAll('.transcript-slot')) {
    const slotBox = slot.getBoundingClientRect();
    if (slotBox.bottom < viewport.top || slotBox.top > viewport.bottom) continue;
    for (const node of slot.querySelectorAll('*')) {
      const box = node.getBoundingClientRect();
      if (box.height > 0 && box.bottom > deepestPainted) deepestPainted = box.bottom;
    }
  }
  const blankBelowContent = Math.round(viewport.bottom - deepestPainted);

  // Blocks must not overlap or drift apart. A row is only measured once mounted, so any
  // row still sitting on the 140px estimate is positioned wrong: measured live, that put
  // rows up to 549px on top of each other with the text stacked, and left gaps between
  // -154px and +81px where they should be uniform.
  const ordered = [...document.querySelectorAll('.transcript-slot')].sort(
    (a, b) => Number(a.dataset.index) - Number(b.dataset.index),
  );
  let overlappingBlocks = 0;
  let worstBlockOverlapPx = 0;
  let unmeasuredRows = 0;
  let worstBlockGapPx = 0;
  const blockGaps = [];
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const current = ordered[i];
    const next = ordered[i + 1];
    if (Number(next.dataset.index) !== Number(current.dataset.index) + 1) continue;
    const startOf = (el) => Number.parseFloat((el.style.transform.match(/-?[\d.]+/) || [0])[0]);
    const reserved = startOf(next) - startOf(current);
    // A row still holding the flat estimate was never measured, so its position is wrong.
    if (Math.abs(reserved - ESTIMATED_ROW_PX) < 1 && current.offsetHeight !== ESTIMATED_ROW_PX)
      unmeasuredRows += 1;
    const overlap =
      current.getBoundingClientRect().bottom - next.getBoundingClientRect().top;
    if (overlap > 1) {
      overlappingBlocks += 1;
      worstBlockOverlapPx = Math.max(worstBlockOverlapPx, Math.round(overlap));
    }
    // Measured between painted pixels, not slot boxes. Cards used to add their own bottom
    // margins on top of the slot's padding, which is invisible in the box geometry -- the
    // margin is inside the measured height -- but doubled the gap a reader sees, so
    // spacing alternated between 20px and 40px down the transcript.
    const paintedEdge = (element, edge) => {
      let value = edge === 'bottom' ? -1e9 : 1e9
      for (const node of element.querySelectorAll('*')) {
        const box = node.getBoundingClientRect()
        if (box.height <= 0) continue
        if (edge === 'bottom') {
          if (box.bottom > value) value = box.bottom
        } else if (box.top < value) value = box.top
      }
      return value
    }
    // New user turns intentionally add top padding. Keep detecting accidental
    // gaps within turns by removing only that measured, explicit contribution.
    const scale = next.offsetHeight > 0 ? next.getBoundingClientRect().height / next.offsetHeight : 1;
    const turnGap = next.dataset.turnStart === 'true'
      ? Number.parseFloat(getComputedStyle(next).paddingTop) * scale : 0;
    const contentGap = Math.round(paintedEdge(next, 'top') - paintedEdge(current, 'bottom') - turnGap)
    worstBlockGapPx = Math.max(worstBlockGapPx, contentGap)
    blockGaps.push(contentGap)
  }

  return {
    windowWidth: window.innerWidth,
    mountedSlots: slots.length,
    seededItems: seeded,
    visibleRows,
    overlappingRows,
    worstOverlapPx,
    columnWidth: Math.round(columnBox.width),
    columnRight: Math.round(columnBox.right),
    panelLeft: Math.round(panelBox.left),
    panelOpaque: !/rgba\\([^)]*,\\s*0?\\.\\d+\\s*\\)/.test(bg),
    panelVisible: panelBox.width > 200,
    panelInsideBody:
      panelBox.right <= bodyBox.right + 1 &&
      panelBox.top >= bodyBox.top - 1 &&
      panelBox.bottom <= bodyBox.bottom + 1,
    bottomGapPx: Math.round(gap),
    atBottom: Math.abs(gap) < 60,
    gapAfterReturnPx: Math.round(gapAfterReturn),
    followButtonAfterReturn,
    blankBelowContentPx: blankBelowContent,
    overlappingBlocks,
    worstBlockOverlapPx,
    worstBlockGapPx,
    // Spacing must be uniform: one rule owns it, so every pair reads the same.
    blockGapSpreadPx: blockGaps.length
      ? Math.max(...blockGaps) - Math.min(...blockGaps)
      : 0,
    unmeasuredRows,
  };
})(${SEEDED_ITEMS}, ${ESTIMATED_ROW_PX})`

function check(result) {
  if (result.error) return [`error: ${result.error}`]
  const failures = []

  const allowedSlots = Math.max(result.visibleRows * 6, 30)
  if (result.mountedSlots > allowedSlots) {
    failures.push(
      `${result.mountedSlots} rows mounted for ${result.visibleRows} on screen ` +
        `(max ${allowedSlots}) -- transcript is not windowed`,
    )
  }
  if (result.visibleRows === 0) failures.push('no transcript rows on screen')

  if (!result.atBottom) {
    failures.push(`transcript sits ${result.bottomGapPx}px above the newest message`)
  }

  if (Math.abs(result.gapAfterReturnPx) > 60) {
    failures.push(
      `returning to the bottom landed ${result.gapAfterReturnPx}px short`,
    )
  }
  if (result.followButtonAfterReturn) {
    failures.push('최신 내용으로 button still showing after returning to the bottom')
  }
  if (result.blankBelowContentPx > 120 || result.blankBelowContentPx < 16) {
    failures.push(
      `${result.blankBelowContentPx}px between the last message and the composer`,
    )
  }

  if (result.overlappingBlocks > 0) {
    failures.push(
      `${result.overlappingBlocks} blocks overlap by up to ${result.worstBlockOverlapPx}px`,
    )
  }
  if (result.unmeasuredRows > 0) {
    failures.push(
      `${result.unmeasuredRows} rows positioned on the size estimate instead of measured`,
    )
  }
  if (result.worstBlockGapPx > 24) {
    failures.push(`${result.worstBlockGapPx}px gap between blocks`)
  }
  if (result.blockGapSpreadPx > 6) {
    failures.push(
      `block spacing varies by ${result.blockGapSpreadPx}px instead of being uniform`,
    )
  }

  if (result.columnWidth <= 100) {
    failures.push(`reading column measured ${result.columnWidth}px wide`)
  }

  if (result.windowWidth >= 980) {
    if (result.overlappingRows > 0) {
      failures.push(
        `panel covers ${result.overlappingRows} rows (${result.worstOverlapPx}px)`,
      )
    }
    if (result.columnRight > result.panelLeft) {
      failures.push('reading column extends past the panel edge')
    }
  } else if (!result.panelOpaque) {
    failures.push('narrow-window panel overlays the transcript while translucent')
  }

  if (!result.panelVisible) failures.push('panel did not open')
  if (!result.panelInsideBody) failures.push('panel escaped the conversation area')
  return failures
}

const MODEL_PROFILES = 37
const WHEEL_STEP_PX = 200

const openModelMenuProbe = `(async (profiles) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80 && !document.querySelector('.composer-model > button'); i += 1) await wait(100);
  const trigger = document.querySelector('.composer-model > button');
  if (!trigger) return { error: 'model menu trigger not found' };
  if (!document.querySelector('.model-catalog-picker')) trigger.click();
  for (let i = 0; i < 80 && !document.querySelector('.model-catalog-picker'); i += 1) await wait(25);
  const menu = document.querySelector('.model-catalog-picker');
  if (!menu) return { error: 'model menu never opened' };
  const header = menu.querySelector('header');
  const scroll = menu.querySelector('.model-catalog-list');
  if (!header || !scroll) return { error: 'model menu has no header or option list' };

  const groups = [...scroll.querySelectorAll('.model-catalog-group')];
  const rowsIn = () => scroll.querySelectorAll('.model-catalog-group > .model-catalog-row').length;
  if (groups.length === 0 || rowsIn() === 0) return { error: 'model menu has no options' };
  for (let i = 1, copies = Math.ceil(profiles / rowsIn()); i < copies; i += 1) {
    for (const group of groups) scroll.append(group.cloneNode(true));
  }
  await wait(120);

  // The app zooms its shell (.app-shell { zoom: 1.1 }), so rects inside it are in root
  // pixels while the styles they are checked against are in the shell's own pixels: a
  // menu sitting exactly on max-height reads 10% taller than its cap without this.
  const shell = document.querySelector('.app-shell');
  const appZoom = shell ? Number.parseFloat(window.getComputedStyle(shell).zoom) || 1 : 1;

  const menuBox = menu.getBoundingClientRect();
  const headerBox = header.getBoundingClientRect();
  const scrollBox = scroll.getBoundingClientRect();
  // Point at the list where a user can see it, which is not its centre while it is
  // running past the clipped edge.
  const visibleTop = Math.max(scrollBox.top, menuBox.top, 0);
  const visibleBottom = Math.min(scrollBox.bottom, menuBox.bottom, window.innerHeight);
  return {
    viewportHeight: Math.round(window.innerHeight),
    appZoom,
    optionCount: rowsIn(),
    menuTop: Math.round(menuBox.top),
    menuBottom: Math.round(menuBox.bottom),
    menuHeight: Math.round(menuBox.height),
    menuMaxHeight: Math.round(Number.parseFloat(window.getComputedStyle(menu).maxHeight)),
    headerTop: Math.round(headerBox.top),
    headerBottom: Math.round(headerBox.bottom),
    listTop: Math.round(scrollBox.top),
    listBottom: Math.round(scrollBox.bottom),
    listClientHeight: scroll.clientHeight,
    listContentHeight: scroll.scrollHeight,
    scrollRange: scroll.scrollHeight - scroll.clientHeight,
    listCenterX: Math.round((scrollBox.left + scrollBox.right) / 2),
    listCenterY: Math.round((visibleTop + Math.max(visibleTop, visibleBottom)) / 2),
  };
})(${MODEL_PROFILES})`

const readModelMenuProbe = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(250);
  const menu = document.querySelector('.model-catalog-picker');
  if (!menu) return { error: 'model menu closed while scrolling' };
  const header = menu.querySelector('header');
  const scroll = menu.querySelector('.model-catalog-list');
  const rows = [...scroll.querySelectorAll('.model-catalog-group > .model-catalog-row')];
  if (rows.length === 0) return { error: 'model list is empty' };
  const lastBox = rows[rows.length - 1].getBoundingClientRect();
  const menuBox = menu.getBoundingClientRect();
  const headerBox = header.getBoundingClientRect();
  const scrollBox = scroll.getBoundingClientRect();
  const result = {
    optionCount: rows.length,
    scrollTop: Math.round(scroll.scrollTop),
    scrollRange: scroll.scrollHeight - scroll.clientHeight,
    menuTop: Math.round(menuBox.top),
    menuBottom: Math.round(menuBox.bottom),
    headerTop: Math.round(headerBox.top),
    headerBottom: Math.round(headerBox.bottom),
    listTop: Math.round(scrollBox.top),
    listBottom: Math.round(scrollBox.bottom),
    lastOptionTop: Math.round(lastBox.top),
    lastOptionBottom: Math.round(lastBox.bottom),
  };
  // Leave the page as the next pass expects it: menu closed, transcript back at the
  // newest message (a wheel that escapes the popover lands behind it).
  const trigger = document.querySelector('.composer-model > button');
  if (trigger) trigger.click();
  await wait(150);
  const transcript = document.querySelector('.transcript');
  if (transcript) transcript.scrollTop = transcript.scrollHeight;
  return result;
})()`

const BOTTOM_TOLERANCE_PX = 60
const HISTORY_TOLERANCE_PX = 4

const toggleProbe = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const transcript = document.querySelector('.transcript');
  // The header's panel button opens the list of panels and closes whatever is open; the inspector
  // is the list's session info entry (data-session-info).
  const toggle = document.querySelector('[data-panel-toggle]');
  if (!transcript || !toggle) return { error: 'transcript or panel button is missing' };

  const panelOpen = () => Boolean(document.querySelector('.inspector'));
  const columnWidth = () => {
    const column = document.querySelector('.transcript-column');
    return column ? Math.round(column.getBoundingClientRect().width) : 0;
  };
  const bottomGap = () =>
    Math.round(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight);
  const followButton = () =>
    [...document.querySelectorAll('button')].some((b) =>
      (b.textContent || '').includes('최신 내용으로'),
    );
  // The first entry the viewport top edge actually reaches, including one it only
  // partially shows. Re-queried every reading: a re-measure remounts rows.
  const topEntry = () => {
    const viewport = transcript.getBoundingClientRect();
    for (const node of document.querySelectorAll('[id^="transcript-"]')) {
      const box = node.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.bottom <= viewport.top + 1) continue;
      return { id: node.id, top: Math.round((box.top - viewport.top) * 10) / 10 };
    }
    return null;
  };
  // The reflow lands over several frames, so nothing is read until the position, the
  // height and the reading width have held still for two ticks in a row.
  const settle = async () => {
    let previous = '';
    let stable = 0;
    for (let i = 0; i < 40; i += 1) {
      await wait(40);
      const now = [
        Math.round(transcript.scrollTop),
        transcript.scrollHeight,
        transcript.clientHeight,
        columnWidth(),
      ].join(':');
      stable = now === previous ? stable + 1 : 0;
      previous = now;
      if (stable >= 2) return;
    }
  };
  const snapshot = () => ({

    open: panelOpen(),
    gap: bottomGap(),
    follow: followButton(),
    width: columnWidth(),
    entry: topEntry(),
    sameTranscript: transcript === document.querySelector('.transcript'),
  });
  const togglePanel = async () => {
    const closing = panelOpen();
    toggle.click();
    await wait(60);
    await settle();
    if (!closing) {
      // the list stands in the slot now: the inspector replaces it
      document.querySelector('.panel-launcher [data-session-info]')?.click();
      await wait(60);
      await settle();
    }
    return snapshot();
  };

  const cases = {};
  if (panelOpen()) await togglePanel();

  // Following the newest message: opening the panel, then closing it, must leave the view
  // at the bottom both times.
  transcript.scrollTop = transcript.scrollHeight;
  await wait(700);
  cases.bottomOpen = { before: snapshot(), after: await togglePanel() };
  cases.bottomClose = { before: snapshot(), after: await togglePanel() };

  // Reading older content: the block at the viewport top is the reading position, and it
  // has to survive both directions of the toggle.
  transcript.scrollTop = Math.round(transcript.scrollHeight * 0.35);
  await wait(700);
  cases.historyOpen = { before: snapshot(), after: await togglePanel() };
  cases.historyClose = { before: snapshot(), after: await togglePanel() };
  return cases;
})()`

function checkToggles(cases, reflow) {
  if (cases.error) return [`panel toggle: ${cases.error}`]
  const failures = []
  const widthCheck = (label, before, after, expectWider) => {
    if (!reflow) return
    const changed = expectWider ? after.width > before.width + 20 : after.width < before.width - 20
    if (!changed) {
      failures.push(
        `${label}: reading column did not ${expectWider ? 'widen' : 'narrow'} ` +
          `(${before.width} -> ${after.width})`,
      )
    }
  }
  const panelCheck = (label, after, expectOpen) => {
    if (after.open !== expectOpen) {
      failures.push(`${label}: panel is ${after.open ? 'open' : 'closed'} after the toggle`)
    }
    if (!after.sameTranscript) {
      failures.push(`${label}: the transcript was remounted by the toggle`)
    }
  }
  const bottomCase = (label, before, after, expectOpen, expectWider) => {
    panelCheck(label, after, expectOpen)
    if (Math.abs(after.gap) > BOTTOM_TOLERANCE_PX) {
      failures.push(
        `${label}: view sits ${after.gap}px from the newest message after the toggle`,
      )
    }
    if (after.follow) {
      failures.push(`${label}: 최신 내용으로 is showing while following the bottom`)
    }
    widthCheck(label, before, after, expectWider)
  }
  const historyCase = (label, before, after, expectOpen, expectWider) => {
    panelCheck(label, after, expectOpen)
    if (!before.follow) {
      failures.push(`${label}: older content was not detected before the toggle`)
    }
    if (!after.follow) {
      failures.push(`${label}: the view went to the bottom instead of keeping its place`)
    }
    if (!before.entry || !after.entry) {
      failures.push(`${label}: no entry at the viewport top to compare`)
    } else if (after.entry.id !== before.entry.id) {
      failures.push(
        `${label}: the block at the viewport top changed ` +
          `(${before.entry.id} -> ${after.entry.id})`,
      )
    } else {
      const moved = Math.abs(after.entry.top - before.entry.top)
      if (moved > HISTORY_TOLERANCE_PX) {
        failures.push(
          `${label}: the block at the viewport top moved ${moved.toFixed(1)}px`,
        )
      }
    }
    widthCheck(label, before, after, expectWider)
  }

  bottomCase('closed -> open at the bottom', cases.bottomOpen.before, cases.bottomOpen.after, true, false)
  bottomCase('open -> closed at the bottom', cases.bottomClose.before, cases.bottomClose.after, false, true)
  historyCase('closed -> open in history', cases.historyOpen.before, cases.historyOpen.after, true, false)
  historyCase('open -> closed in history', cases.historyClose.before, cases.historyClose.after, false, true)
  return failures
}

const TYPED_LINES =
  'typing into the composer while the scrollbar flickers must not move the blocks below '.repeat(24)
const COMPOSER_MAX_HEIGHT_PX = 196
const TYPING_SETTLE_MS = 250

const typingProbe = `(async (typed, settleMs, maxComposerPx) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80 && !document.querySelector('.session-row'); i += 1) await wait(100);
  const row = document.querySelector('.session-row');
  if (!row) return { error: 'no session rows' };
  row.click();
  for (let i = 0; i < 80 && !document.querySelector('.transcript-column'); i += 1) await wait(100);
  const transcript = document.querySelector('.transcript');
  const column = document.querySelector('.transcript-column');
  const textarea = document.querySelector('.composer textarea');
  if (!transcript || !column || !textarea) return { error: 'transcript or composer is missing' };
  await wait(1200);

  // Reading older content, so the restoration has an anchor to preserve and a jump is
  // visible as a moved block rather than as a scroll position nobody can see.
  transcript.scrollTop = Math.round(transcript.scrollHeight * 0.45);
  await wait(900);

  // The correction loop writes from inside a requestAnimationFrame callback, while the
  // only scrollTop assignment a gesture or the follow correction makes happens outside
  // one, so the flag separates the restoration's writes from everything else.
  let inFrame = false;
  const restores = [];
  const requestFrame = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) =>
    requestFrame((time) => {
      inFrame = true;
      try {
        return callback(time);
      } finally {
        inFrame = false;
      }
    });
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get() {
      return descriptor.get.call(this);
    },
    set(value) {
      if (inFrame && this.classList && this.classList.contains('transcript')) {
        restores.push({ at: Math.round(performance.now()), value: Math.round(value) });
      }
      return descriptor.set.call(this, value);
    },
  });

  // The two blocks whose bounding boxes this is about: the first two entries painted in
  // the viewport, re-read every frame because a re-wrap remounts rows.
  // The two blocks the reader is looking at: the block the viewport top edge falls on, and the
  // one after it -- the same rule the transcript's own anchor uses. Deliberately not "every
  // entry intersecting the viewport": this case grows the composer by 159px, and the viewport's
  // bottom edge moves up with it, which dropped a block that was still there and still where it
  // was and read as a 999px move. The offset from the viewport top is what the reader's eye is
  // on; the bottom edge is the composer's business.
  const visiblePair = () => {
    const viewport = transcript.getBoundingClientRect();
    return [...document.querySelectorAll('.transcript-entry')]
      .map((entry) => ({ id: entry.id || 'tool-run', box: entry.getBoundingClientRect() }))
      .filter((entry) => entry.box.width > 0 && entry.box.height > 0 && entry.box.bottom > viewport.top + 1)
      .slice(0, 2)
      .map((entry) => ({ id: entry.id, top: Math.round((entry.box.top - viewport.top) * 100) / 100 }));
  };
  const geometry = () => ({
    readingWidth: transcript.offsetWidth,
    scrollTop: Math.round(transcript.scrollTop * 100) / 100,
    pair: visiblePair(),
  });

  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  if (textarea.disabled) return { error: 'the composer is read-only in this window' };
  // The composer owns its own growth; this runs the same rule against the text it is
  // holding, so the height the transcript loses is the height typing really costs it.
  const growComposer = () => {
    textarea.style.height = 'auto';
    textarea.style.height = 
      \`\${Math.min(Math.max(textarea.scrollHeight, 52), maxComposerPx)}px\`;
  };
  // Emptied first: this probe runs at more than one window size against the same
  // renderer, and a composer left full from the previous case cannot grow again.
  textarea.focus();
  setter.call(textarea, '');
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  growComposer();
  await wait(200);
  const composerHeightStart = Math.round(textarea.getBoundingClientRect().height);
  if (composerHeightStart >= maxComposerPx) {
    return { error: 'the composer starts at its ceiling (' + composerHeightStart + 'px)' };
  }
  const before = geometry();
  restores.length = 0;
  let stop = false;
  let driftPx = 0;
  const ticker = (async () => {
    while (!stop) {
      const pair = visiblePair();
      if (pair.length !== before.pair.length) {
        driftPx = Math.max(driftPx, 999);
      } else {
        for (let i = 0; i < pair.length; i += 1) {
          if (pair[i].id !== before.pair[i].id) {
            driftPx = Math.max(driftPx, 999);
          } else {
            driftPx = Math.max(driftPx, Math.abs(pair[i].top - before.pair[i].top));
          }
        }
      }
      await wait(16);
    }
  })();

  // Typed in two halves: the first grows the composer by a line, the second crosses the
  // height where the scrollbar flips.
  const half = Math.floor(typed.length / 2);
  let composerGrowthPx = 0;
  for (const chunk of [typed.slice(0, half), typed.slice(half)]) {
    textarea.focus();
    setter.call(textarea, chunk);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    growComposer();
    await wait(500);
    composerGrowthPx = Math.max(
      composerGrowthPx,
      Math.round(textarea.getBoundingClientRect().height) - composerHeightStart,
    );
    // The flicker itself: the scrollbar comes and goes without the transcript being
    // given a different width. The real composer does this to itself as lines are added.
    transcript.style.overflowY = 'hidden';
    await wait(300);
    transcript.style.overflowY = '';
    await wait(300);
  }
  await wait(settleMs);
  stop = true;
  await ticker;
  const after = geometry();
  return {
    restores: restores.length,
    // Bounded: only the frame times and values are useful in the log, and a long
    // restoration would otherwise print sixty of them.
    restoreWrites: restores.slice(0, 6),
    driftPx: Math.round(driftPx * 100) / 100,
    readingWidth: before.readingWidth,
    readingWidthAfter: after.readingWidth,
    textareaHeightBefore: composerHeightStart,
    textareaHeightAfter: Math.round(textarea.getBoundingClientRect().height),
    composerGrowthPx,
    composerValue: textarea.value.length,
    composerScrollHeight: textarea.scrollHeight,
    composerDisabled: textarea.disabled,
    columnWidth: column.clientWidth,
    columnWidthAfter: Math.round(column.getBoundingClientRect().width),
    scrollTopMoved: Math.abs(after.scrollTop - before.scrollTop) > 0.5,
    before,
    after,
  };
})(${JSON.stringify(TYPED_LINES)}, ${TYPING_SETTLE_MS}, ${COMPOSER_MAX_HEIGHT_PX})`

function checkTyping(result) {
  if (result.error) return [`typing: ${result.error}`]
  const failures = []
  if (result.composerScrollHeight <= COMPOSER_MAX_HEIGHT_PX) {
    failures.push(
      `typing: the typed text is too short to grow the composer ` +
        `(${result.composerScrollHeight}px of it)`,
    )
  }
  if (result.composerGrowthPx <= 0) {
    failures.push(
      `typing: the composer did not grow (${result.textareaHeightBefore}px throughout)`,
    )
  }
  if (result.columnWidth === result.columnWidthAfter) {
    failures.push(
      `typing: the flicker did not reach the column (${result.columnWidth}px throughout)`,
    )
  }
  if (result.readingWidthAfter !== result.readingWidth) {
    failures.push(
      `typing: the reading width changed (${result.readingWidth} -> ` +
        `${result.readingWidthAfter}px)`,
    )
  }
  if (result.restores > 0) {
    failures.push(
      `typing: ${result.restores} anchored restoration frames ran for a layout the ` +
        `reading width does not depend on (first wrote ${result.restoreWrites[0]?.value})`,
    )
  }
  if (result.driftPx > HISTORY_TOLERANCE_PX) {
    failures.push(`typing: a block moved ${result.driftPx}px under the reader`)
  }
  return failures
}

const FOLLOW_NOTCH_PX = 120
const FOLLOW_UP_STEPS = 5
const FOLLOW_BAND_TARGET = 0.7
const FOLLOW_WHEEL_SETTLE_MS = 260
const FOLLOW_JUMP_SETTLE_MS = 900
const FOLLOW_SEND_POLL_MS = 700
const FOLLOW_SEND_POLL_STEP_MS = 25
const FOLLOW_AWAY_NOTCHES = 2
const FOLLOW_AWAY_NOTCH_GAP_MS = 40
const FOLLOW_AWAY_SETTLE_MS = 200
const FOLLOW_STREAM_END_MS = 1700
const FOLLOW_LATEST_SETTLE_MS = 1600

const followSetupProbe = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80 && !document.querySelector('.session-row'); i += 1) await wait(100);
  const row = document.querySelector('.session-row');
  if (!row) return { error: 'no session rows' };
  row.click();
  for (let i = 0; i < 80 && !document.querySelector('.transcript-column'); i += 1) await wait(100);
  const transcript = document.querySelector('.transcript');
  if (!transcript) return { error: 'transcript never rendered' };
  await wait(1200);
  // Following the newest message, whatever the previous case left behind; a scripted
  // scrollTop carries no intent, so the gesture below is the only claim on the view.
  transcript.scrollTop = transcript.scrollHeight;
  await wait(900);
  const box = transcript.getBoundingClientRect();
  return {
    centerX: Math.round((box.left + box.right) / 2),
    centerY: Math.round((box.top + box.bottom) / 2),
  };
})()`

const followReading = `(() => {
  const transcript = document.querySelector('.transcript');
  if (!transcript) return { error: 'transcript is missing', atMs: performance.now() };
  const viewport = transcript.getBoundingClientRect();
  // Geometrically topmost, not first in DOM order: mounted slots are in arbitrary order, and
  // the point is the sentence under the reader's eye.
  let entry = null;
  for (const node of document.querySelectorAll('[id^="transcript-"]')) {
    const box = node.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) continue;
    if (box.bottom <= viewport.top + 1) continue;
    if (box.top >= viewport.bottom) continue;
    if (!entry || box.top < entry.top) entry = { id: node.id, top: box.top };
  }
  // The progress row trails the reply as its own slot and has no entry id, so the newest
  // block is the newest slot that holds one.
  const slots = [...document.querySelectorAll('.transcript-slot')].filter((slot) =>
    slot.querySelector('[id^="transcript-"]'),
  );
  const last = slots.length
    ? slots.reduce((newest, slot) =>
        Number(slot.dataset.index) > Number(newest.dataset.index) ? slot : newest,
      )
    : null;
  const lastEntry = last?.querySelector('[id^="transcript-"]') ?? null;
  return {
    atMs: performance.now(),
    gap: Math.round(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight),
    scrollTop: Math.round(transcript.scrollTop * 10) / 10,
    clientHeight: transcript.clientHeight,
    chip: [...document.querySelectorAll('button')].some((b) =>
      (b.textContent || '').includes('최신 내용으로'),
    ),
    entry: entry
      ? { id: entry.id, offset: Math.round((entry.top - viewport.top) * 10) / 10 }
      : null,
    // The newest block, where it sits, and how much text it renders. Content arriving under the
    // reader is what this has to be able to name: either a newer row appeared, or the reply's own
    // text grew -- it is one block whose height changes, not a new row per chunk.
    newest: lastEntry
      ? {
          id: lastEntry.id,
          index: Number(last.dataset.index),
          chars: (lastEntry.textContent || '').trim().length,
        }
      : null,
  };
})`

const followSnapshotProbe = followReading + '()'

const followPromptProbe = `(async (pollMs, stepMs) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const read = () => ${followReading}();
  const startedAtMs = performance.now();
  const textarea = document.querySelector('.composer textarea');
  if (!textarea) return { error: 'the composer is missing' };
  if (textarea.disabled) return { error: 'the composer is read-only in this window' };
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  textarea.focus();
  setter.call(textarea, '읽던 자리를 지킨다. '.repeat(60));
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(250);
  // The button is the click a user makes; the Enter is the same submit for a composer whose
  // send slot has not re-rendered from the typed text yet. Either way the arrival is what the
  // case reads, not the submission.
  const send = document.querySelector('.composer .send-button:not(.send-button--stop)');
  const clickedAtMs = performance.now();
  if (send) send.click();
  else textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  let state = read();
  let readings = 1;
  while (
    state.gap > ${BOTTOM_TOLERANCE_PX} ||
    state.chip
  ) {
    if (state.atMs - clickedAtMs >= pollMs) break;
    await wait(stepMs);
    state = read();
    readings += 1;
  }
  const convergedAtMs =
    state.gap <= ${BOTTOM_TOLERANCE_PX} && !state.chip
      ? Math.round(state.atMs - clickedAtMs)
      : null;
  return { submitted: true, startedAtMs, clickedAtMs, convergedAtMs, readings, state };
})(${FOLLOW_SEND_POLL_MS}, ${FOLLOW_SEND_POLL_STEP_MS})`

const followLatestProbe = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const chip = [...document.querySelectorAll('button')].find((b) =>
    (b.textContent || '').includes('최신 내용으로'),
  );
  if (!chip) return { error: '최신 내용으로 is not showing while reading' };
  chip.click();
  await wait(${FOLLOW_LATEST_SETTLE_MS});
  return { clicked: true };
})()`

async function runFollowCase(win, wheel) {
  const setup = await win.webContents.executeJavaScript(followSetupProbe)
  if (setup.error) return { error: setup.error }
  const snapshot = () => win.webContents.executeJavaScript(followSnapshotProbe)

  let before = await snapshot()
  for (let step = 0; step < FOLLOW_UP_STEPS; step += 1) {
    if (before.error) break
    if (before.gap >= before.clientHeight * FOLLOW_BAND_TARGET) break
    await wheel(setup.centerX, setup.centerY, -FOLLOW_NOTCH_PX)
    await new Promise((r) => setTimeout(r, FOLLOW_WHEEL_SETTLE_MS))
    before = await snapshot()
  }

  await wheel(setup.centerX, setup.centerY, FOLLOW_NOTCH_PX)
  await new Promise((r) => setTimeout(r, FOLLOW_JUMP_SETTLE_MS))
  const afterNotch = await snapshot()

  const sentAt = Date.now()
  const prompted = await win.webContents.executeJavaScript(followPromptProbe)
  const afterSend = prompted.error ? prompted : prompted.state
  const clickAt = sentAt + (prompted.clickedAtMs ?? 0) - (prompted.startedAtMs ?? 0)

  for (let step = 0; step < FOLLOW_AWAY_NOTCHES; step += 1) {
    await wheel(setup.centerX, setup.centerY, -FOLLOW_NOTCH_PX)
    await new Promise((r) => setTimeout(r, FOLLOW_AWAY_NOTCH_GAP_MS))
  }
  await new Promise((r) => setTimeout(r, FOLLOW_AWAY_SETTLE_MS))
  const scrolledAway = await snapshot()

  await new Promise((r) =>
    setTimeout(r, Math.max(0, FOLLOW_STREAM_END_MS - (Date.now() - clickAt))),
  )
  const afterStream = await snapshot()

  const latest = await win.webContents.executeJavaScript(followLatestProbe)
  const afterButton = latest.error ? latest : await snapshot()
  const sinceClick = (reading) =>
    reading.atMs === undefined || prompted.error ? null : Math.round(reading.atMs - prompted.clickedAtMs)
  const awayAtMs = sinceClick(scrolledAway)
  const streamEndAtMs = sinceClick(afterStream)
  return {
    before,
    afterNotch,
    prompted,
    afterSend,
    scrolledAway,
    afterStream,
    latest,
    afterButton,
    timing: {
      sendToNewestMs: prompted.convergedAtMs ?? null,
      awayAtMs,
      streamEndAtMs,
      streamedForMs:
        awayAtMs === null || streamEndAtMs === null ? null : streamEndAtMs - awayAtMs,
    },
  }
}

function checkFollowJump(follow) {
  if (follow.error) return [`small downward scroll: ${follow.error}`]
  if (!follow.before || follow.before.error || !follow.afterNotch || follow.afterNotch.error) {
    return [`small downward scroll: the reading position could not be read`]
  }
  const failures = []
  const before = follow.before
  const afterNotch = follow.afterNotch

  if (!(before.gap > 40 && before.gap < before.clientHeight)) {
    failures.push(
      `small downward scroll: the view is not inside the slack band ` +
        `(${before.gap}px above the bottom of a ${before.clientHeight}px viewport)`,
    )
  }
  if (!before.chip) {
    failures.push(
      'small downward scroll: the wheel up did not take the view off the bottom ' +
        '(최신 내용으로 is not showing)',
    )
  }

  const notchDownPx = Math.round(afterNotch.scrollTop - before.scrollTop)
  if (notchDownPx < FOLLOW_NOTCH_PX * 0.5 || notchDownPx > FOLLOW_NOTCH_PX * 2) {
    failures.push(
      `small downward scroll: one wheel notch moved the view ${notchDownPx}px ` +
        `(a ${FOLLOW_NOTCH_PX}px notch, from ${before.gap}px above the bottom)`,
    )
  }
  if (afterNotch.gap <= 40) {
    failures.push(
      `small downward scroll: the view jumped to ${afterNotch.gap}px above the newest content`,
    )
  }
  if (!afterNotch.chip) {
    failures.push(
      'small downward scroll: the view started following again on a downward notch',
    )
  }

  if (follow.prompted.error) {
    failures.push(`sent request: ${follow.prompted.error}`)
  } else if (!follow.afterSend || follow.afterSend.error) {
    failures.push('sent request: the reading position could not be read')
  } else {
    const sent = follow.afterSend
    if (sent.gap > BOTTOM_TOLERANCE_PX) {
      failures.push(
        `sent request: the view stayed where it was instead of the newest content ` +
          `(${sent.gap}px above the bottom after ${FOLLOW_SEND_POLL_MS}ms, ` +
          `tolerance ${BOTTOM_TOLERANCE_PX}px)`,
      )
    }
    if (sent.chip) {
      failures.push(
        'sent request: the view did not hand back to the newest content ' +
          '(최신 내용으로 is still showing)',
      )
    }
  }

  if (!follow.scrolledAway || follow.scrolledAway.error) {
    failures.push('reading while the reply streamed: the reading position could not be read')
  } else if (!follow.afterStream || follow.afterStream.error) {
    failures.push('reading while the reply streamed: the reading position could not be read')
  } else {
    const away = follow.scrolledAway
    const after = follow.afterStream
    const streamedForMs = follow.timing?.streamedForMs ?? 0
    if (!away.chip) {
      failures.push(
        'reading while the reply streamed: the wheel up did not take the view off the ' +
          'newest content (최신 내용으로 is not showing)',
      )
    }
    if (!away.entry || !after.entry) {
      failures.push('reading while the reply streamed: no block at the viewport top to compare')
    } else if (after.entry.id !== away.entry.id) {
      failures.push(
        `reading while the reply streamed: the text under the reader changed ` +
          `(${away.entry.id} -> ${after.entry.id})`,
      )
    } else {
      const drifted = Math.abs(after.entry.offset - away.entry.offset)
      if (drifted > HISTORY_TOLERANCE_PX) {
        failures.push(
          `reading while the reply streamed: the block under the reader moved ` +
            `${drifted.toFixed(1)}px in ${streamedForMs}ms of chunks`,
        )
      }
    }
    if (!away.newest || !after.newest) {
      failures.push(
        'reading while the reply streamed: no reply under the reader to watch ' +
          `(${away.newest?.id ?? 'none'} -> ${after.newest?.id ?? 'none'})`,
      )
    } else if (
      after.newest.index < away.newest.index ||
      (after.newest.index === away.newest.index &&
        after.newest.chars <= away.newest.chars)
    ) {
      failures.push(
        `reading while the reply streamed: no content arrived under the reader in ` +
          `${streamedForMs}ms (${away.newest.id} at ${away.newest.index} with ` +
          `${away.newest.chars} characters -> ${after.newest.id} at ${after.newest.index} ` +
          `with ${after.newest.chars})`,
      )
    }
    if (!after.chip) {
      failures.push('reading while the reply streamed: 최신 내용으로 went away while reading')
    }
  }

  if (follow.latest.error) {
    failures.push(`newest content: ${follow.latest.error}`)
  } else if (!follow.afterButton || follow.afterButton.error) {
    failures.push('newest content: the reading position could not be read')
  } else if (
    Math.abs(follow.afterButton.gap) > BOTTOM_TOLERANCE_PX ||
    follow.afterButton.chip
  ) {
    failures.push(
      `newest content: the button went to ${follow.afterButton.gap}px ` +
        `above the newest content (tolerance ${BOTTOM_TOLERANCE_PX}px)`,
    )
  }
  return failures
}

function checkModelMenu(opened, scrolled) {
  if (opened.error) return [`model menu: ${opened.error}`]
  if (scrolled.error) return [`model menu: ${scrolled.error}`]
  const failures = []

  if (opened.optionCount < MODEL_PROFILES || scrolled.optionCount < MODEL_PROFILES) {
    failures.push(
      `model list padding was lost (${opened.optionCount}/${scrolled.optionCount} of ${MODEL_PROFILES} rows)`,
    )
  }
  if (opened.menuTop < 0 || opened.menuBottom > opened.viewportHeight + 1) {
    failures.push(
      `model menu runs off screen (${opened.menuTop}..${opened.menuBottom} of ${opened.viewportHeight})`,
    )
  }
  if (opened.menuHeight > opened.menuMaxHeight * opened.appZoom + 1) {
    failures.push(
      `model menu is ${opened.menuHeight}px tall against a ` +
        `${Math.round(opened.menuMaxHeight * opened.appZoom)}px cap`,
    )
  }
  if (opened.scrollRange <= 0) {
    failures.push(
      `model list does not scroll: ${opened.listClientHeight}px box for ` +
        `${opened.listContentHeight}px of ${opened.optionCount} profiles`,
    )
  }
  if (scrolled.listBottom > scrolled.menuBottom + 1) {
    failures.push(
      `model list runs ${scrolled.listBottom - scrolled.menuBottom}px past the menu edge`,
    )
  }
  if (scrolled.listTop < opened.headerBottom - 1) {
    failures.push('model list overlaps the menu header')
  }
  if (Math.abs(scrolled.headerTop - opened.headerTop) > 1) {
    failures.push(
      `menu header moved ${scrolled.headerTop - opened.headerTop}px while the list scrolled`,
    )
  }
  if (scrolled.headerTop < scrolled.menuTop - 1 || scrolled.headerBottom > scrolled.menuBottom + 1) {
    failures.push('menu header is clipped by the menu')
  }

  if (scrolled.scrollTop <= 0) {
    failures.push(
      `wheel over the model list did not scroll it (scrollTop ${scrolled.scrollTop})`,
    )
  }
  if (scrolled.scrollTop < scrolled.scrollRange - 4) {
    failures.push(
      `wheel stopped ${scrolled.scrollRange - scrolled.scrollTop}px short of the last profile`,
    )
  }
  if (
    scrolled.lastOptionBottom > scrolled.listBottom + 1 ||
    scrolled.lastOptionTop < scrolled.listTop - 1
  ) {
    failures.push('last profile is outside the list after scrolling to the end')
  }
  return failures
}

const RUNNING_SESSION_TITLE = 'Codex router cleanup'

const composerGesturesProbe = `(async (runningTitle) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80 && !document.querySelector('.session-row'); i += 1) await wait(100);
  const row = [...document.querySelectorAll('.session-row')].find(
    (candidate) => (candidate.textContent || '').includes(runningTitle),
  );
  if (!row) return { error: 'the running session (' + runningTitle + ') is not in the rail' };
  row.click();
  let textarea = null;
  for (let i = 0; i < 80; i += 1) {
    textarea = document.querySelector('.composer textarea');
    if (textarea) break;
    await wait(100);
  }
  if (!textarea) return { error: 'the composer never rendered for ' + runningTitle };

  const stopButton = () => document.querySelector('.composer .send-button--stop');
  const sendButton = () => document.querySelector('.composer .send-button');
  // Whether a turn is open is read from the same slot the user reads it from: the stop
  // button only exists while the draft is empty, and the arrow beside a draft only says
  // 이어서 보내기 while a turn is open.
  const turnLive = () => {
    const stop = stopButton();
    if (stop) return !stop.disabled;
    const send = sendButton();
    return !!send && send.title === '이어서 보내기';
  };
  for (let i = 0; i < 80 && !turnLive(); i += 1) await wait(100);
  if (!turnLive()) {
    return { error: 'the composer does not read a running turn for ' + runningTitle };
  }
  await wait(300);

  const chips = () => [...document.querySelectorAll('.composer-queue-item')];
  const chipTexts = () => chips().map((chip) => {
    const label = chip.querySelector('.composer-queue-text');
    return label ? label.textContent : '';
  });
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  const setDraft = (text) => {
    textarea.focus();
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  };
  // Every gesture is a real keydown on the textarea, and what the handlers did with it is
  // read from the event itself: dispatchEvent returns false only when a listener prevented
  // the default, and the document-level bubble listener runs after React's root handler has
  // had its say, so defaultPrevented is the composer's own answer and not the record
  // of an unrelated listener.
  const press = (init, key) => {
    const event = new KeyboardEvent('keydown', Object.assign({
      key: key || 'Enter',
      bubbles: true,
      cancelable: true,
    }, init));
    let defaultPrevented = null;
    const record = (seen) => { defaultPrevented = seen.defaultPrevented; };
    document.addEventListener('keydown', record);
    const notCanceled = textarea.dispatchEvent(event);
    document.removeEventListener('keydown', record);
    return { notCanceled, defaultPrevented, live: turnLive() };
  };
  const state = () => ({
    chips: chips().length,
    chipTexts: chipTexts(),
    draft: textarea.value,
    live: turnLive(),
  });

  const texts = {
    lineBreak: '줄바꿈은 요청이 아니다',
    queued: '대기열에 들어갈 요청',
    discarded: '버릴 요청',
    kept: '버리기 전에 쓰던 초안',
    ime: '조합 중에 누른 Enter',
  };

  setDraft('');
  await wait(150);
  const start = state();

  // Shift+Enter, the three states the one branch has to cover. The composition one is the
  // IME delivering a plain Enter for the newline; the last one is the window a commit
  // leaves behind, so the commit and the keydown go out back to back -- the window is
  // 100ms wide and anything in between would be testing a different state.
  setDraft(texts.lineBreak);
  await wait(150);
  const drafted = state();
  const shiftPlain = press({ shiftKey: true });
  await wait(200);
  const afterShiftPlain = state();
  const shiftComposing = press({ shiftKey: true, isComposing: true });
  await wait(200);
  const afterShiftComposing = state();
  textarea.dispatchEvent(
    new CompositionEvent('compositionend', { bubbles: true, data: texts.lineBreak }),
  );
  const shiftAfterCommit = press({ shiftKey: true });
  await wait(200);
  const afterShiftCommit = state();

  // The other side: a settled plain Enter still has to be claimed, which behind an open
  // turn means the request is held and the draft lets go of the text.
  setDraft(texts.queued);
  await wait(150);
  const plainEnter = press({});
  await wait(300);
  const afterPlain = state();

  // ⌥↑ takes the newest held request back into the draft, so the chip has to be gone and
  // its text has to be what is being edited again.
  const pullKeydown = press({ altKey: true }, 'ArrowUp');
  await wait(300);
  const afterPull = state();

  // The × beside a chip discards that chip alone, with a draft typed beside it -- so
  // "the draft was left alone" is a fact about a non-empty composer rather than about an
  // empty one that a discard could have emptied unnoticed.
  setDraft(texts.discarded);
  await wait(150);
  press({});
  await wait(300);
  setDraft(texts.kept);
  await wait(150);
  const beforeDiscard = state();
  const discardButton = document.querySelector('.composer-queue-discard');
  if (discardButton) discardButton.click();
  await wait(300);
  const afterDiscard = state();

  // An Enter pressed mid-composition submits from the commit that follows it, not from the
  // keydown. Running that pair proves the composer's composition handlers are live in this
  // renderer, which is what makes the follow-up-window keydown above a measurement of that
  // window instead of of a handler that was never reached. The chip it holds is discarded
  // again so the case leaves the queue as it found it.
  textarea.dispatchEvent(
    new CompositionEvent('compositionstart', { bubbles: true, data: texts.ime }),
  );
  setDraft(texts.ime);
  await wait(150);
  const imeComposingEnter = press({});
  const imeBeforeCommit = state();
  textarea.dispatchEvent(
    new CompositionEvent('compositionend', { bubbles: true, data: texts.ime }),
  );
  await wait(300);
  const afterImeCommit = state();
  const imeDiscard = document.querySelector('.composer-queue-discard');
  if (imeDiscard) imeDiscard.click();
  await wait(250);

  return {
    sessionLabel: textarea.getAttribute('aria-label'),
    texts,
    start,
    drafted,
    shiftPlain,
    afterShiftPlain,
    shiftComposing,
    afterShiftComposing,
    shiftAfterCommit,
    afterShiftCommit,
    plainEnter,
    afterPlain,
    pullKeydown,
    afterPull,
    beforeDiscard,
    afterDiscard,
    imeComposingEnter,
    imeBeforeCommit,
    afterImeCommit,
    final: state(),
  };
})(${JSON.stringify(RUNNING_SESSION_TITLE)})`

function checkComposerGestures(result) {
  if (result.error) return [`composer gestures: ${result.error}`]
  const failures = []
  const texts = result.texts

  if (!result.start.live || !result.afterPull.live || !result.final.live) {
    failures.push(
      'composer gestures: the turn ended while the gestures ran (the queue releases itself when it does)',
    )
  }

  const shiftStates = [
    ['plain', result.shiftPlain, result.afterShiftPlain],
    ['mid-composition', result.shiftComposing, result.afterShiftComposing],
    ['inside the commit follow-up window', result.shiftAfterCommit, result.afterShiftCommit],
  ]
  for (const [label, keydown, after] of shiftStates) {
    if (!keydown.notCanceled || keydown.defaultPrevented === true) {
      failures.push(
        `composer gestures: Shift+Enter (${label}) left the keydown to the textarea ` +
          `(dispatchEvent returned ${keydown.notCanceled}, defaultPrevented ${keydown.defaultPrevented})`,
      )
    }
    if (after.chips !== result.start.chips) {
      failures.push(
        `composer gestures: Shift+Enter (${label}) queued ${after.chips} request(s) ` +
          `(${JSON.stringify(after.chipTexts)}) instead of leaving the line break in the draft`,
      )
    }
    if (after.draft !== texts.lineBreak) {
      failures.push(
        `composer gestures: Shift+Enter (${label}) changed the draft ` +
          `(${JSON.stringify(texts.lineBreak)} -> ${JSON.stringify(after.draft)})`,
      )
    }
  }

  if (!result.plainEnter.defaultPrevented) {
    failures.push(
      'composer gestures: a plain Enter was left to the textarea instead of submitting the draft',
    )
  }
  if (result.afterPlain.chips !== result.start.chips + 1 || result.afterPlain.chipTexts[0] !== texts.queued) {
    failures.push(
      `composer gestures: a plain Enter held ${JSON.stringify(result.afterPlain.chipTexts)} ` +
        `instead of the submitted request`,
    )
  }
  if (result.afterPlain.draft !== '') {
    failures.push(
      `composer gestures: a plain Enter left the submitted text in the draft ` +
        `(${JSON.stringify(result.afterPlain.draft)})`,
    )
  }

  if (!result.pullKeydown.defaultPrevented) {
    failures.push(
      'composer gestures: Alt+ArrowUp was left to the textarea instead of pulling the queued request',
    )
  }
  if (result.afterPull.chips !== result.start.chips) {
    failures.push(
      `composer gestures: Alt+ArrowUp left ${result.afterPull.chips} request(s) queued ` +
        `(${JSON.stringify(result.afterPull.chipTexts)})`,
    )
  }
  if (result.afterPull.draft !== texts.queued) {
    failures.push(
      `composer gestures: Alt+ArrowUp put ${JSON.stringify(result.afterPull.draft)} in the draft ` +
        `instead of the pulled request (${JSON.stringify(texts.queued)})`,
    )
  }

  if (result.beforeDiscard.chips !== result.start.chips + 1 || result.beforeDiscard.chipTexts[0] !== texts.discarded) {
    failures.push(
      `composer gestures: the chip to discard was not on the queue ` +
        `(${JSON.stringify(result.beforeDiscard.chipTexts)})`,
    )
  }
  if (result.beforeDiscard.draft !== texts.kept) {
    failures.push(
      `composer gestures: the second draft did not reach the composer ` +
        `(${JSON.stringify(result.beforeDiscard.draft)})`,
    )
  }
  if (result.afterDiscard.chips !== result.start.chips) {
    failures.push(
      `composer gestures: the × left ${result.afterDiscard.chips} request(s) queued ` +
        `(${JSON.stringify(result.afterDiscard.chipTexts)})`,
    )
  }
  if (result.afterDiscard.draft !== texts.kept) {
    failures.push(
      `composer gestures: the × changed the draft it was clicked beside ` +
        `(${JSON.stringify(texts.kept)} -> ${JSON.stringify(result.afterDiscard.draft)})`,
    )
  }

  if (!result.imeComposingEnter.defaultPrevented) {
    failures.push(
      'composer gestures: an Enter pressed mid-composition was left to the textarea',
    )
  }
  if (result.imeBeforeCommit.chips !== result.start.chips || result.imeBeforeCommit.draft !== texts.ime) {
    failures.push(
      `composer gestures: the mid-composition Enter submitted on its own ` +
        `(${JSON.stringify(result.imeBeforeCommit.chipTexts)}, draft ${JSON.stringify(result.imeBeforeCommit.draft)})`,
    )
  }
  if (result.afterImeCommit.chips !== result.start.chips + 1 || result.afterImeCommit.chipTexts[0] !== texts.ime) {
    failures.push(
      `composer gestures: the composition commit did not submit the armed Enter ` +
        `(${JSON.stringify(result.afterImeCommit.chipTexts)})`,
    )
  }

  return failures
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1400, height: 900, show: false })
  await win.loadFile(path.join(root, 'dist', 'index.html'), {
    query: { backend: 'mock', seedTranscript: String(SEEDED_ITEMS) },
  })
  win.webContents.setZoomFactor(1.1)
  await new Promise((r) => setTimeout(r, 300))

  win.webContents.debugger.attach('1.3')
  const wheel = (x, y, deltaY) =>
    win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY,
      pointerType: 'mouse',
    })

  const failures = []
  for (const [width, height] of [
    [1400, 900],
    [1000, 820],
    [880, 780],
  ]) {
    win.setSize(width, height)
    await new Promise((r) => setTimeout(r, 900))
    const result = await win.webContents.executeJavaScript(probe)
    console.log(JSON.stringify(result))
    for (const failure of check(result)) failures.push(`${width}px: ${failure}`)

    const opened = await win.webContents.executeJavaScript(openModelMenuProbe)
    console.log(JSON.stringify(opened))
    if (!opened.error) {
      const steps = Math.min(Math.ceil(opened.scrollRange / WHEEL_STEP_PX) + 3, 40)
      for (let i = 0; i < steps; i += 1) {
        await wheel(opened.listCenterX, opened.listCenterY, WHEEL_STEP_PX)
        await new Promise((r) => setTimeout(r, 50))
      }
    }
    const scrolled = opened.error
      ? opened
      : await win.webContents.executeJavaScript(readModelMenuProbe)
    console.log(JSON.stringify(scrolled))
    for (const failure of checkModelMenu(opened, scrolled)) {
      failures.push(`${width}px: ${failure}`)
    }
  }

  for (const [width, height] of [
    [1400, 900],
    [880, 780],
  ]) {
    win.setSize(width, height)
    await new Promise((r) => setTimeout(r, 900))
    const cases = await win.webContents.executeJavaScript(toggleProbe)
    console.log(JSON.stringify(cases))
    for (const failure of checkToggles(cases, width >= 980)) {
      failures.push(`${width}px: ${failure}`)
    }

    const typing = await win.webContents.executeJavaScript(typingProbe)
    console.log(JSON.stringify(typing))
    for (const failure of checkTyping(typing)) failures.push(`${width}px: ${failure}`)
  }

  win.setSize(1400, 900)
  await new Promise((r) => setTimeout(r, 900))
  const follow = await runFollowCase(win, wheel)
  console.log(JSON.stringify(follow))
  for (const failure of checkFollowJump(follow)) failures.push(`1400px: ${failure}`)

  win.setSize(1400, 900)
  await new Promise((r) => setTimeout(r, 900))
  const gestures = await win.webContents.executeJavaScript(composerGesturesProbe)
  console.log(JSON.stringify(gestures))
  for (const failure of checkComposerGestures(gestures)) {
    failures.push(`1400px: ${failure}`)
  }

  clearTimeout(failAfter)
  const uiRegression = await win.webContents.executeJavaScript(`(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const issues = [];
    document.querySelector('.session-row').click();
    await wait(500);
    if (document.querySelector('.recent-requests')) issues.push('recent request strip still visible');
    const mode = document.querySelector('button[aria-label="대화 표시 방식"]');
    if (!mode) issues.push('view mode trigger missing');
    else {
      if (!['요약', '기본', '상세'].includes(mode.querySelector('span').textContent)) issues.push('view mode trigger must use short label');
      if (mode.getBoundingClientRect().width > 90) issues.push('view mode trigger too wide');
      if (getComputedStyle(mode).getPropertyValue('-webkit-app-region') !== 'no-drag') issues.push('view mode trigger intercepts clicks as window dragging');
      mode.click();
      await wait(100);
      const menu = document.querySelector('[role="listbox"][aria-label="대화 표시 방식"]');
      if (!menu || menu.querySelectorAll('[role="option"]').length !== 3) issues.push('view mode choices missing');
      if (menu) {
        const bounds = menu.getBoundingClientRect();
        if (bounds.top < mode.getBoundingClientRect().bottom || bounds.right > innerWidth) issues.push('view mode menu misaligned');
        menu.querySelector('[role="option"]').click();
        await wait(100);
        if (!mode.textContent.includes('요약')) issues.push('view mode selection not applied');
      }
    }
    const note = document.querySelector('.inspector-section > p');
    if (note && parseFloat(getComputedStyle(note).fontSize) > 12) issues.push('inspector note oversized');
    if (document.body.textContent.includes('시간 확인 불가')) issues.push('unknown timing placeholder visible');
    if (document.querySelector('.turn-header')) issues.push('removed turn controls still visible');
    if (document.querySelector('.composer-enter-mode')) issues.push('removed Enter mode chip still visible');
    const settings = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === '설정');
    if (!settings) issues.push('settings entry missing');
    else {
      settings.click();
      await wait(400);
      // the dialog opens on 일반, where the Enter behavior lives
      await wait(200);
      const trigger = document.querySelector('button[aria-label="실행 중 Enter 동작"]');
      if (!trigger) issues.push('running Enter dropdown missing');
      else {
        trigger.click();
        await wait(100);
        const menu = document.querySelector('[role="listbox"][aria-label="실행 중 Enter 동작"]');
        if (!menu) issues.push('running Enter menu did not open');
        else for (const label of menu.querySelectorAll('button > span')) {
          const text = label.getBoundingClientRect();
          const bounds = menu.getBoundingClientRect();
          if (text.right > bounds.right + 1 || text.left < bounds.left - 1 || label.scrollWidth > label.clientWidth + 1) issues.push('running Enter option overflows');
        }
      }
    }
    return issues;
  })()`)
  failures.push(...uiRegression)
  for (const failure of failures) console.error(`  ${failure}`)
  console.log(
    failures.length === 0
      ? 'Inspector open smoke passed'
      : 'Inspector open smoke FAILED',
  )
  app.exit(failures.length === 0 ? 0 : 1)
})
