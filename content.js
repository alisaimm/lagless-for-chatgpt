(() => {
  if (window.__smoothGptLoaded) return;
  window.__smoothGptLoaded = true;

  const ACTIVE_ATTR = 'data-sgpt-active';
  const FEED_ATTR = 'data-sgpt-feed';
  const STATE_ATTR = 'data-sgpt-cv';
  const HEIGHT_VAR = '--sgpt-h';

  const SCROLLER_SELECTOR = '[data-thread-reading]';
  const RESPONSE_SELECTOR = '[data-dil-response]';
  const FALLBACK_TURN_SELECTOR =
    'article[data-testid^="conversation-turn-"], section[data-testid^="conversation-turn-"]';
  const COMPOSER_SELECTOR =
    '[data-composer-input-layout], [data-composer-rows], [contenteditable="true"], textarea';
  const COMPOSER_IGNORE_SELECTOR = '[data-composer-input-layout], [data-composer-rows]';
  const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'LINK', 'META', 'NOSCRIPT']);

  const BUFFER_PRESETS = {
    tight: 0,
    balanced: 1000,
    wide: 2200,
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    bufferPreset: 'tight',
  };

  const SCROLL_IDLE_MS = 140;
  const COOL_DELAY_MS = 500;
  const TYPING_PAUSE_MS = 450;
  const RESIZE_DEBOUNCE_MS = 240;
  const STREAM_SETTLE_MS = 320;
  const MUTATION_SETTLE_MS = 200;
  const IDLE_WARM_NODE_BUDGET = 300;
  const COOL_IDLE_TIMEOUT_MS = 1500;
  const IDLE_POLL_MS = 1200;

  const requestIdle =
    typeof window.requestIdleCallback === 'function'
      ? window.requestIdleCallback.bind(window)
      : (cb) => setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 4 }), 32);
  const cancelIdle =
    typeof window.cancelIdleCallback === 'function'
      ? window.cancelIdleCallback.bind(window)
      : clearTimeout;

  let settings = { ...DEFAULT_SETTINGS };
  let suspendedForPrint = false;
  let waitingForFonts = false;

  let scroller = null;
  let lastScrollerWidth = 0;
  let scrollerTop = 0;
  let scrollerClientH = 900;
  let scrollDir = 1;
  let typingUntil = 0;

  const tracked = new Set();
  const bufferSet = new Set();
  const warmQueue = new Set();
  const pendingCool = new Set();
  const pendingMeasure = new Set();
  const pendingForceMeasure = new Set();
  const delayedMeasureTimers = new Map();
  const nodeCounts = new WeakMap();
  const lastKnownTop = new WeakMap();

  let bufferObserver = null;
  let contentObserver = null;
  let resizeObserver = null;
  let ancestorObservers = [];

  let measureRaf = 0;
  let warmDelayTimer = 0;
  let warmIdleId = 0;
  let coolTimer = 0;
  let coolIdleId = 0;
  let pruneTimer = 0;
  let resizeTimer = 0;
  let rebindTimer = 0;
  let pollTimer = 0;

  function normalizePreset(value) {
    if (value === 'balanced' || value === 'wide') return value;
    return 'tight';
  }

  function getBufferPx() {
    return BUFFER_PRESETS[settings.bufferPreset];
  }

  function isEffective() {
    return settings.enabled && !suspendedForPrint;
  }

  function hasTrackedAncestor(el) {
    let cur = el.parentElement;
    while (cur && cur !== scroller) {
      if (cur.hasAttribute(STATE_ATTR)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function findScroller() {
    const direct = document.querySelector(SCROLLER_SELECTOR);
    if (direct instanceof HTMLElement) return direct;

    const seed = document.querySelector(`${RESPONSE_SELECTOR}, ${FALLBACK_TURN_SELECTOR}`);
    let cur = seed ? seed.parentElement : null;
    while (cur && cur !== document.documentElement) {
      const oy = getComputedStyle(cur).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function markFeedContainers() {
    if (!scroller) return;
    const composer = scroller.querySelector(COMPOSER_SELECTOR);

    for (const child of scroller.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (composer && (child === composer || child.contains(composer))) {
        child.removeAttribute(FEED_ATTR);
        continue;
      }
      if (child.querySelector(RESPONSE_SELECTOR) || child.querySelector(FALLBACK_TURN_SELECTOR)) {
        if (child.getAttribute(FEED_ATTR) !== '1') {
          child.setAttribute(FEED_ATTR, '1');
        }
      }
    }

    for (const res of scroller.querySelectorAll(RESPONSE_SELECTOR)) {
      if (!(res instanceof HTMLElement)) continue;
      if (composer && (res === composer || res.contains(composer))) continue;
      if (res.getAttribute(FEED_ATTR) !== '1') {
        res.setAttribute(FEED_ATTR, '1');
      }
    }
  }

  function collectTargets(root) {
    const results = [];
    if (!(root instanceof HTMLElement)) return results;

    if (root.matches(RESPONSE_SELECTOR)) {
      for (const child of root.children) {
        if (child instanceof HTMLElement && !SKIP_TAGS.has(child.tagName)) {
          results.push(child);
        }
      }
      return results;
    }

    const responses = root.querySelectorAll(RESPONSE_SELECTOR);
    if (responses.length > 0) {
      for (const res of responses) {
        for (const child of res.children) {
          if (child instanceof HTMLElement && !SKIP_TAGS.has(child.tagName)) {
            results.push(child);
          }
        }
      }
      return results;
    }

    if (root.parentElement && root.parentElement.matches(RESPONSE_SELECTOR)) {
      if (!SKIP_TAGS.has(root.tagName)) results.push(root);
      return results;
    }

    // Fallback when [data-dil-response] is absent on another ChatGPT build/route.
    if (scroller && !scroller.querySelector(RESPONSE_SELECTOR)) {
      if (root.matches(FALLBACK_TURN_SELECTOR)) {
        results.push(root);
      } else {
        for (const turn of root.querySelectorAll(FALLBACK_TURN_SELECTOR)) {
          if (turn instanceof HTMLElement) results.push(turn);
        }
      }
    }

    return results;
  }

  function cancelDelayedMeasure(el) {
    const timer = delayedMeasureTimers.get(el);
    if (timer !== undefined) {
      clearTimeout(timer);
      delayedMeasureTimers.delete(el);
    }
  }

  function scheduleDelayedMeasure(el, delayMs, force = false) {
    cancelDelayedMeasure(el);
    const timer = setTimeout(() => {
      delayedMeasureTimers.delete(el);
      if (!el.isConnected || !scroller || !isEffective()) return;
      queueMeasure(el, force);
    }, delayMs);
    delayedMeasureTimers.set(el, timer);
  }

  function untrack(el, clearStyles) {
    cancelDelayedMeasure(el);
    tracked.delete(el);
    bufferSet.delete(el);
    warmQueue.delete(el);
    pendingCool.delete(el);
    pendingMeasure.delete(el);
    pendingForceMeasure.delete(el);
    if (bufferObserver) bufferObserver.unobserve(el);
    if (clearStyles && el instanceof HTMLElement) {
      el.removeAttribute(STATE_ATTR);
      el.style.removeProperty(HEIGHT_VAR);
    }
  }

  function pruneDisconnected() {
    for (const el of tracked) {
      if (!el.isConnected) untrack(el, false);
    }
  }

  function schedulePrune() {
    if (pruneTimer) return;
    pruneTimer = setTimeout(() => {
      pruneTimer = 0;
      pruneDisconnected();
    }, 500);
  }

  function findViewportAnchor() {
    if (!scroller) return null;
    const list = scroller.querySelectorAll(`[${STATE_ATTR}]`);
    if (list.length === 0) return null;

    const sRect = scroller.getBoundingClientRect();
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const el = list[mid];
      const r = el.getBoundingClientRect();
      if (r.bottom < sRect.top) {
        lo = mid + 1;
      } else if (r.top > sRect.bottom) {
        hi = mid - 1;
      } else {
        return { el, top: r.top };
      }
    }
    return null;
  }

  function scheduleFontRemeasureIfNeeded() {
    if (waitingForFonts || !document.fonts || document.fonts.status === 'loaded') return;
    waitingForFonts = true;
    document.fonts.ready.then(() => {
      waitingForFonts = false;
      if (scroller && scroller.isConnected && isEffective()) {
        remeasureAll();
      }
    });
  }

  function isTrailingChild(el, lastResponse) {
    if (!lastResponse || el.parentElement !== lastResponse) return false;
    const len = lastResponse.children.length;
    return el === lastResponse.children[len - 1] || (len >= 2 && el === lastResponse.children[len - 2]);
  }

  function measureAndLock(elements, force = false, preserveAnchor = false) {
    if (!scroller || !isEffective() || elements.length === 0) return;

    const list = [];
    for (const el of elements) {
      if (!(el instanceof HTMLElement) || !el.isConnected || SKIP_TAGS.has(el.tagName)) continue;
      if (!force && tracked.has(el)) continue;
      if (hasTrackedAncestor(el)) continue;
      list.push(el);
    }
    if (list.length === 0) return;

    const anchor = preserveAnchor ? findViewportAnchor() : null;
    const bufferPx = getBufferPx();

    // Pass 1: normalize margin collapsing via layout containment without interleaving reads.
    for (const el of list) {
      el.setAttribute(STATE_ATTR, 'pre');
    }

    // Pass 2: single batched read of exact content-box height.
    const sRect = scroller.getBoundingClientRect();
    scrollerTop = sRect.top;
    if (sRect.height > 0) scrollerClientH = sRect.height;
    const bufTop = sRect.top - bufferPx;
    const bufBottom = sRect.bottom + bufferPx;

    const measured = [];
    const rejected = [];
    let mayShiftAnchor = false;

    for (const el of list) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        rejected.push(el);
        mayShiftAnchor = true;
        continue;
      }
      const cs = getComputedStyle(el);
      if (
        cs.position === 'fixed' ||
        cs.position === 'sticky' ||
        cs.display === 'none' ||
        cs.display === 'contents' ||
        cs.display === 'inline'
      ) {
        rejected.push(el);
        mayShiftAnchor = true;
        continue;
      }
      const extra =
        (parseFloat(cs.paddingTop) || 0) +
        (parseFloat(cs.paddingBottom) || 0) +
        (parseFloat(cs.borderTopWidth) || 0) +
        (parseFloat(cs.borderBottomWidth) || 0);
      const contentH = Math.max(0, r.height - extra);
      const inBuf = bufferPx > 0 && r.bottom >= bufTop && r.top <= bufBottom;

      if (anchor && (r.top < anchor.top || el === anchor.el)) {
        mayShiftAnchor = true;
      }
      if (force || !nodeCounts.has(el)) {
        nodeCounts.set(el, el.getElementsByTagName('*').length + 1);
      }
      lastKnownTop.set(el, r.top);
      measured.push({ el, contentH, inBuf });
    }

    // Pass 3: single batched write to lock measured heights.
    for (const el of rejected) {
      untrack(el, true);
    }

    for (const { el, contentH, inBuf } of measured) {
      warmQueue.delete(el);
      pendingCool.delete(el);
      el.style.setProperty(HEIGHT_VAR, `${contentH.toFixed(2)}px`);

      if (inBuf) {
        el.setAttribute(STATE_ATTR, 'warm');
        bufferSet.add(el);
      } else {
        el.setAttribute(STATE_ATTR, 'skip');
        bufferSet.delete(el);
      }

      if (!tracked.has(el)) {
        tracked.add(el);
        if (bufferObserver) bufferObserver.observe(el);
      }
    }

    if (measured.length > 0) {
      scheduleFontRemeasureIfNeeded();
    }

    if (anchor && mayShiftAnchor && anchor.el.isConnected) {
      const delta = anchor.el.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 0.5) {
        scroller.scrollTop += delta;
      }
    }
  }

  function queueMeasure(el, force = false) {
    if (force) {
      pendingForceMeasure.add(el);
      pendingMeasure.delete(el);
    } else if (!pendingForceMeasure.has(el)) {
      pendingMeasure.add(el);
    }

    if (!measureRaf) {
      measureRaf = requestAnimationFrame(() => {
        measureRaf = 0;
        const normalBatch = pendingMeasure.size > 0 ? [...pendingMeasure] : [];
        const forceBatch = pendingForceMeasure.size > 0 ? [...pendingForceMeasure] : [];
        pendingMeasure.clear();
        pendingForceMeasure.clear();

        if (normalBatch.length > 0) measureAndLock(normalBatch, false, true);
        if (forceBatch.length > 0) measureAndLock(forceBatch, true, true);
      });
    }
  }

  function scheduleWarmIdle(delayMs = SCROLL_IDLE_MS) {
    if (warmQueue.size === 0 || getBufferPx() <= 0 || !isEffective()) return;
    clearTimeout(warmDelayTimer);
    if (warmIdleId) {
      cancelIdle(warmIdleId);
      warmIdleId = 0;
    }

    const typingWait = Math.ceil(typingUntil - performance.now());
    const wait = Math.max(delayMs, typingWait > 0 ? typingWait + 40 : 0);

    warmDelayTimer = setTimeout(() => {
      warmDelayTimer = 0;
      if (warmQueue.size === 0 || getBufferPx() <= 0 || !isEffective()) return;
      // Omit timeout so extra screens pre-warm strictly during genuine idle periods.
      warmIdleId = requestIdle(drainWarmQueue);
    }, wait);
  }

  function drainWarmQueue(deadline) {
    warmIdleId = 0;
    if (!scroller || !isEffective() || getBufferPx() <= 0 || warmQueue.size === 0) {
      warmQueue.clear();
      return;
    }

    if (performance.now() < typingUntil) {
      scheduleWarmIdle(SCROLL_IDLE_MS);
      return;
    }

    const focusY = scrollerTop + scrollerClientH * (0.5 + scrollDir * 0.6);
    const candidates = [];

    for (const el of warmQueue) {
      if (!el.isConnected || !tracked.has(el) || !bufferSet.has(el)) {
        warmQueue.delete(el);
        continue;
      }
      if (el.getAttribute(STATE_ATTR) === 'warm') {
        warmQueue.delete(el);
        continue;
      }
      candidates.push(el);
    }
    if (candidates.length === 0) return;

    candidates.sort((a, b) => {
      const da = Math.abs((lastKnownTop.get(a) ?? focusY) - focusY);
      const db = Math.abs((lastKnownTop.get(b) ?? focusY) - focusY);
      return da - db;
    });

    let nodesWarmed = 0;
    for (const el of candidates) {
      warmQueue.delete(el);
      pendingCool.delete(el);
      el.setAttribute(STATE_ATTR, 'warm');
      nodesWarmed += nodeCounts.get(el) ?? 40;
      if (nodesWarmed >= IDLE_WARM_NODE_BUDGET) break;
      if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 2) break;
    }

    if (warmQueue.size > 0) {
      warmIdleId = requestIdle(drainWarmQueue);
    }
  }

  function scheduleCoolFlush(delayMs = COOL_DELAY_MS) {
    if (coolTimer || coolIdleId || pendingCool.size === 0 || getBufferPx() <= 0) return;
    coolTimer = setTimeout(() => {
      coolTimer = 0;
      if (!scroller || !isEffective() || getBufferPx() <= 0 || pendingCool.size === 0) {
        pendingCool.clear();
        return;
      }
      const typingWait = Math.ceil(typingUntil - performance.now());
      if (typingWait > 0) {
        scheduleCoolFlush(typingWait + 40);
        return;
      }
      coolIdleId = requestIdle(
        () => {
          coolIdleId = 0;
          if (!scroller || !isEffective() || getBufferPx() <= 0) {
            pendingCool.clear();
            return;
          }
          const innerTypingWait = Math.ceil(typingUntil - performance.now());
          if (innerTypingWait > 0) {
            scheduleCoolFlush(innerTypingWait + 40);
            return;
          }
          for (const el of pendingCool) {
            if (!el.isConnected || !tracked.has(el) || bufferSet.has(el)) continue;
            if (el.getAttribute(STATE_ATTR) !== 'skip') {
              el.setAttribute(STATE_ATTR, 'skip');
            }
          }
          pendingCool.clear();
        },
        { timeout: COOL_IDLE_TIMEOUT_MS }
      );
    }, delayMs);
  }

  function handleBufferEntries(entries) {
    let sawEnter = false;
    let sawExit = false;

    for (const entry of entries) {
      const el = entry.target;
      if (!tracked.has(el)) continue;

      const nextTop = entry.boundingClientRect.top;
      const prevTop = lastKnownTop.get(el);
      lastKnownTop.set(el, nextTop);
      if (prevTop !== undefined) {
        const delta = nextTop - prevTop;
        if (Math.abs(delta) >= 8) {
          scrollDir = delta < 0 ? 1 : -1;
        }
      }
      if (entry.rootBounds && entry.rootBounds.height > 0) {
        scrollerTop = entry.rootBounds.top;
        scrollerClientH = entry.rootBounds.height;
      }

      if (entry.isIntersecting) {
        bufferSet.add(el);
        pendingCool.delete(el);
        if (el.getAttribute(STATE_ATTR) === 'skip') {
          warmQueue.add(el);
          sawEnter = true;
        }
      } else {
        bufferSet.delete(el);
        warmQueue.delete(el);
        if (el.getAttribute(STATE_ATTR) === 'warm') {
          pendingCool.add(el);
          sawExit = true;
        }
      }
    }

    if (sawEnter) scheduleWarmIdle(SCROLL_IDLE_MS);
    if (sawExit) scheduleCoolFlush(COOL_DELAY_MS);
  }

  function disconnectBufferObserver() {
    if (bufferObserver) {
      bufferObserver.disconnect();
      bufferObserver = null;
    }
    clearTimeout(warmDelayTimer);
    warmDelayTimer = 0;
    if (warmIdleId) {
      cancelIdle(warmIdleId);
      warmIdleId = 0;
    }
    clearTimeout(coolTimer);
    coolTimer = 0;
    if (coolIdleId) {
      cancelIdle(coolIdleId);
      coolIdleId = 0;
    }
    bufferSet.clear();
    warmQueue.clear();
    pendingCool.clear();
  }

  function syncBufferMode() {
    if (!scroller) return;
    disconnectBufferObserver();
    const bufferPx = getBufferPx();

    if (bufferPx <= 0) {
      for (const el of tracked) {
        if (el.isConnected && el.getAttribute(STATE_ATTR) !== 'skip') {
          el.setAttribute(STATE_ATTR, 'skip');
        }
      }
      return;
    }

    bufferObserver = new IntersectionObserver(handleBufferEntries, {
      root: scroller,
      rootMargin: `${bufferPx}px 0px ${bufferPx}px 0px`,
      threshold: 0,
    });
    for (const el of tracked) {
      if (el.isConnected) bufferObserver.observe(el);
    }
  }

  function handleMutations(mutations) {
    if (!scroller || !isEffective()) return;

    let sawRemoval = false;
    let sawNewContainer = false;
    let lastResponse = undefined;

    const getLastResponse = () => {
      if (lastResponse === undefined) {
        const all = scroller.querySelectorAll(RESPONSE_SELECTOR);
        lastResponse = all.length > 0 ? all[all.length - 1] : null;
      }
      return lastResponse;
    };

    for (const m of mutations) {
      const target = m.target;
      if (!(target instanceof HTMLElement)) continue;
      if (target.closest(COMPOSER_IGNORE_SELECTOR)) continue;

      if (m.removedNodes.length > 0) sawRemoval = true;
      if (m.addedNodes.length === 0) continue;

      if (target.matches(RESPONSE_SELECTOR)) {
        if (target.getAttribute(FEED_ATTR) !== '1') sawNewContainer = true;
        const trailing = getLastResponse();

        for (const node of m.addedNodes) {
          if (!(node instanceof HTMLElement) || SKIP_TAGS.has(node.tagName)) continue;
          if (isTrailingChild(node, trailing)) {
            scheduleDelayedMeasure(node, STREAM_SETTLE_MS, false);
          } else {
            queueMeasure(node, false);
          }
        }
        continue;
      }

      const owner = target.closest(`[${STATE_ATTR}]`);
      if (owner instanceof HTMLElement) {
        if (owner.getAttribute(STATE_ATTR) === 'skip' && !isTrailingChild(owner, getLastResponse())) {
          scheduleDelayedMeasure(owner, MUTATION_SETTLE_MS, true);
        }
        continue;
      }

      // Keep deferring an untracked streaming tail block until its inner updates settle.
      if (delayedMeasureTimers.size > 0) {
        const res = target.closest(RESPONSE_SELECTOR);
        if (res) {
          let block = target;
          while (block.parentElement && block.parentElement !== res) {
            block = block.parentElement;
          }
          if (delayedMeasureTimers.has(block)) {
            scheduleDelayedMeasure(block, STREAM_SETTLE_MS, false);
            continue;
          }
        }
      }

      for (const node of m.addedNodes) {
        if (!(node instanceof HTMLElement) || node.matches(COMPOSER_IGNORE_SELECTOR)) continue;
        const found = collectTargets(node);
        if (found.length > 0) {
          sawNewContainer = true;
          for (const el of found) queueMeasure(el, false);
        }
      }
    }

    if (sawNewContainer) markFeedContainers();
    if (sawRemoval) schedulePrune();
  }

  function watchAncestorsForSwap(targetScroller) {
    for (const obs of ancestorObservers) obs.disconnect();
    ancestorObservers = [];

    let child = targetScroller;
    let parent = targetScroller.parentElement;
    while (parent) {
      const watchedChild = child;
      const obs = new MutationObserver(() => {
        if (!watchedChild.isConnected) {
          scheduleRebind(60);
        }
      });
      obs.observe(parent, { childList: true, subtree: false });
      ancestorObservers.push(obs);
      if (parent === document.body) break;
      child = parent;
      parent = parent.parentElement;
    }
  }

  function remeasureAll() {
    if (!scroller || !isEffective()) return;
    pruneDisconnected();
    markFeedContainers();
    const targets = new Set(tracked);
    for (const el of collectTargets(scroller)) {
      targets.add(el);
    }
    if (targets.size > 0) {
      measureAndLock([...targets], true, true);
    }
  }

  function teardownScroller(restoreDom, clearActiveAttr = false) {
    disconnectBufferObserver();

    if (contentObserver) {
      contentObserver.disconnect();
      contentObserver = null;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    for (const obs of ancestorObservers) obs.disconnect();
    ancestorObservers = [];

    cancelAnimationFrame(measureRaf);
    measureRaf = 0;
    clearTimeout(pruneTimer);
    pruneTimer = 0;
    clearTimeout(resizeTimer);
    resizeTimer = 0;

    for (const timer of delayedMeasureTimers.values()) clearTimeout(timer);
    delayedMeasureTimers.clear();

    if (restoreDom) {
      // Capture anchor while ACTIVE_ATTR is still applied so layout matches current scrollTop.
      const anchor = scroller ? findViewportAnchor() : null;
      const prevScroller = scroller;
      if (clearActiveAttr) {
        document.documentElement.removeAttribute(ACTIVE_ATTR);
      }
      for (const el of tracked) {
        el.removeAttribute(STATE_ATTR);
        el.style.removeProperty(HEIGHT_VAR);
      }
      for (const el of document.querySelectorAll(`[${STATE_ATTR}]`)) {
        el.removeAttribute(STATE_ATTR);
        if (el instanceof HTMLElement) el.style.removeProperty(HEIGHT_VAR);
      }
      for (const el of document.querySelectorAll(`[${FEED_ATTR}]`)) {
        el.removeAttribute(FEED_ATTR);
      }
      if (anchor && prevScroller && anchor.el.isConnected) {
        const delta = anchor.el.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) prevScroller.scrollTop += delta;
      }
    } else if (clearActiveAttr) {
      document.documentElement.removeAttribute(ACTIVE_ATTR);
    }

    tracked.clear();
    pendingMeasure.clear();
    pendingForceMeasure.clear();
    scroller = null;
    lastScrollerWidth = 0;
  }

  function startIdlePoll() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (!isEffective() || (scroller && scroller.isConnected)) {
        stopIdlePoll();
        return;
      }
      attachIfReady();
    }, IDLE_POLL_MS);
  }

  function stopIdlePoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = 0;
    }
  }

  function attachIfReady() {
    if (!isEffective()) return;
    const candidate = findScroller();
    if (!candidate) {
      if (scroller) teardownScroller(false);
      startIdlePoll();
      return;
    }
    if (candidate === scroller && scroller.isConnected) {
      stopIdlePoll();
      markFeedContainers();
      const initial = collectTargets(scroller);
      if (initial.length > 0) measureAndLock(initial, false, false);
      return;
    }

    teardownScroller(false);
    stopIdlePoll();
    scroller = candidate;

    const initialRect = scroller.getBoundingClientRect();
    lastScrollerWidth = Math.round(initialRect.width);
    scrollerTop = initialRect.top;
    if (initialRect.height > 0) scrollerClientH = initialRect.height;

    markFeedContainers();
    syncBufferMode();

    contentObserver = new MutationObserver(handleMutations);
    contentObserver.observe(scroller, { childList: true, subtree: true });

    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      if (entry.contentRect.height > 0) {
        scrollerClientH = entry.contentRect.height;
      }
      const width = Math.round(entry.contentRect.width);
      if (width <= 0 || Math.abs(width - lastScrollerWidth) < 2) return;
      lastScrollerWidth = width;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        remeasureAll();
      }, RESIZE_DEBOUNCE_MS);
    });
    resizeObserver.observe(scroller);

    watchAncestorsForSwap(scroller);

    const targets = collectTargets(scroller);
    if (targets.length > 0) {
      measureAndLock(targets, false, true);
    }
  }

  function scheduleRebind(delayMs = 120) {
    clearTimeout(rebindTimer);
    rebindTimer = setTimeout(() => {
      rebindTimer = 0;
      if (isEffective()) attachIfReady();
    }, delayMs);
  }

  function applyEnabledState() {
    if (isEffective()) {
      document.documentElement.setAttribute(ACTIVE_ATTR, '1');
      attachIfReady();
    } else {
      stopIdlePoll();
      clearTimeout(rebindTimer);
      rebindTimer = 0;
      teardownScroller(true, true);
    }
  }

  function getStats() {
    pruneDisconnected();
    let skipped = 0;
    let warm = 0;
    let skippedNodes = 0;
    let warmNodes = 0;

    for (const el of tracked) {
      const count = nodeCounts.get(el) ?? 0;
      if (el.getAttribute(STATE_ATTR) === 'skip') {
        skipped++;
        skippedNodes += count;
      } else {
        warm++;
        warmNodes += count;
      }
    }

    return {
      enabled: settings.enabled,
      bufferPreset: settings.bufferPreset,
      bufferPx: getBufferPx(),
      attached: Boolean(scroller && scroller.isConnected),
      totalBlocks: tracked.size,
      skippedBlocks: skipped,
      warmBlocks: warm,
      skippedNodes,
      warmNodes,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    if (message.type === 'getStats') {
      sendResponse(getStats());
      return false;
    }
    if (message.type === 'remeasure') {
      if (isEffective()) {
        attachIfReady();
        remeasureAll();
      }
      sendResponse(getStats());
      return false;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let enabledChanged = false;
    let presetChanged = false;

    if ('enabled' in changes) {
      const next = Boolean(changes.enabled.newValue);
      if (next !== settings.enabled) {
        settings.enabled = next;
        enabledChanged = true;
      }
    }
    if ('bufferPreset' in changes) {
      const next = normalizePreset(changes.bufferPreset.newValue);
      if (next !== settings.bufferPreset) {
        settings.bufferPreset = next;
        presetChanged = true;
      }
    }

    if (enabledChanged) {
      applyEnabledState();
    } else if (presetChanged && isEffective() && scroller) {
      syncBufferMode();
    }
  });

  document.addEventListener(
    'keydown',
    () => {
      typingUntil = performance.now() + TYPING_PAUSE_MS;
    },
    { capture: true, passive: true }
  );

  window.addEventListener('popstate', () => scheduleRebind(150));
  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigatesuccess', () => scheduleRebind(150));
  }

  window.addEventListener('beforeprint', () => {
    if (!settings.enabled) return;
    suspendedForPrint = true;
    document.documentElement.removeAttribute(ACTIVE_ATTR);
  });

  window.addEventListener('afterprint', () => {
    if (!suspendedForPrint) return;
    suspendedForPrint = false;
    if (settings.enabled) {
      document.documentElement.setAttribute(ACTIVE_ATTR, '1');
      if (scroller && scroller.isConnected) {
        syncBufferMode();
      } else {
        attachIfReady();
      }
    }
  });

  chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
    settings = {
      enabled: Boolean(stored.enabled),
      bufferPreset: normalizePreset(stored.bufferPreset),
    };
    applyEnabledState();
  });
})();
