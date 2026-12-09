/**
 * Folio BookReader — Realistic interactive 3D page-turn PDF book reader
 * - "Buch" (Double-Page Spread): Powered by StPageFlip + PDF.js
 * - "Einzel" (Single-Page Book): Dedicated custom 3D page-turn engine with
 *   real-time tactile drag/swipe, dynamic lighting & shadows, stacked paper edges,
 *   corner-peel affordances, and high-DPI LRU offscreen canvas caching.
 */
window.FolioReader = (() => {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
  }

  const STORAGE_KEY = "folio_reading_state_v1";
  const SINGLE_CACHE_MAX = 10;

  const state = {
    isOpen: false,
    book: null,
    pdfDoc: null,
    numPages: 0,
    pageAspect: 0.707,
    pageFlip: null, // Active ONLY in "double" (Buch) mode
    singleEngine: null, // Active ONLY in "single" (Einzel) mode
    engineGen: 0, // Incremented on teardown/rebuild to cancel stale async work
    currentPageIndex: 0, // 0-based
    mode: "double", // "double" | "single"
    manualMode: false,
    zoom: 1,
    paperTheme: localStorage.getItem("folio_paper_theme") || "original",
    renderedPages: new Set(), // Double-page DOM canvases rendered
    renderingPages: new Set(), // Double-page DOM canvases currently rendering
    spCache: new Map(), // Single-page LRU offscreen canvas cache: pageIdx -> { canvas, dpiScale, pageWidth }
    spInFlight: new Map(), // Deduplicated render promises for single-page mode
    pageWidth: 420,
    pageHeight: 594,
    lastViewportW: 0,
    lastViewportH: 0,
    thumbsRendered: false,
    resizeTimer: null,
    hintTimer: null,
    onStateChangeCallback: null,
  };

  // DOM References
  const el = {
    view: document.getElementById("reader-view"),
    stage: document.getElementById("reader-stage"),
    loading: document.getElementById("reader-loading"),
    loadingText: document.getElementById("reader-loading-text"),
    viewport: document.getElementById("book-viewport"),
    zoomLayer: document.getElementById("book-zoom-layer"),
    mount: document.getElementById("flipbook-mount"),
    title: document.getElementById("reader-title"),
    subtitle: document.getElementById("reader-subtitle"),
    backBtn: document.getElementById("reader-back-btn"),
    prevBtn: document.getElementById("prev-page-btn"),
    nextBtn: document.getElementById("next-page-btn"),
    barPrevBtn: document.getElementById("bar-prev-btn"),
    barNextBtn: document.getElementById("bar-next-btn"),
    firstBtn: document.getElementById("first-page-btn"),
    lastBtn: document.getElementById("last-page-btn"),
    scrubber: document.getElementById("page-scrubber"),
    scrubberBookmarks: document.getElementById("scrubber-bookmarks"),
    jumpInput: document.getElementById("page-jump-input"),
    totalLabel: document.getElementById("page-total-label"),
    modeDoubleBtn: document.getElementById("mode-double-btn"),
    modeSingleBtn: document.getElementById("mode-single-btn"),
    zoomOutBtn: document.getElementById("zoom-out-btn"),
    zoomInBtn: document.getElementById("zoom-in-btn"),
    zoomResetBtn: document.getElementById("zoom-reset-btn"),
    themeBtns: document.querySelectorAll(".theme-btn"),
    bookmarkToggleBtn: document.getElementById("bookmark-toggle-btn"),
    bookmarkListBtn: document.getElementById("bookmark-list-btn"),
    bookmarkCountBadge: document.getElementById("bookmark-count-badge"),
    bookmarksPopover: document.getElementById("bookmarks-popover"),
    bookmarksPopoverList: document.getElementById("bookmarks-popover-list"),
    closeBookmarksPopover: document.getElementById("close-bookmarks-popover"),
    thumbsToggleBtn: document.getElementById("thumbs-toggle-btn"),
    thumbsDrawer: document.getElementById("thumbs-drawer"),
    thumbsCloseBtn: document.getElementById("thumbs-close-btn"),
    thumbsGrid: document.getElementById("thumbs-grid"),
    soundToggleBtn: document.getElementById("sound-toggle-btn"),
    soundIconOn: document.getElementById("sound-icon-on"),
    soundIconOff: document.getElementById("sound-icon-off"),
    fullscreenBtn: document.getElementById("fullscreen-btn"),
    gestureHint: document.getElementById("gesture-hint"),
    settingsBtn: document.getElementById("reader-settings-btn"),
    settingsSheet: document.getElementById("mobile-settings-sheet"),
    mssCloseBtn: document.getElementById("mss-close-btn"),
    mssZoomOut: document.getElementById("mss-zoom-out"),
    mssZoomReset: document.getElementById("mss-zoom-reset"),
    mssZoomIn: document.getElementById("mss-zoom-in"),
    mssSoundToggle: document.getElementById("mss-sound-toggle"),
    mssBookmarksList: document.getElementById("mss-bookmarks-list"),
  };

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  /* ---------- Reading State Persistence ---------- */
  function readAllProgress() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function writeAllProgress(map) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    } catch {
      // Ignore quota errors
    }
  }

  function getBookProgress(bookId) {
    const all = readAllProgress();
    return (
      all[bookId] || {
        lastPage: 1,
        totalPages: 0,
        bookmarks: [],
        lastReadAt: null,
      }
    );
  }

  function saveBookProgress(bookId, patch) {
    const all = readAllProgress();
    const prev = all[bookId] || { lastPage: 1, totalPages: 0, bookmarks: [], lastReadAt: null };
    all[bookId] = { ...prev, ...patch };
    writeAllProgress(all);
    if (typeof state.onStateChangeCallback === "function") {
      state.onStateChangeCallback(bookId, all[bookId]);
    }
  }

  /* ---------- Paper Theme & Sound UI ---------- */
  function applyPaperTheme(theme) {
    state.paperTheme = theme;
    localStorage.setItem("folio_paper_theme", theme);
    el.stage.setAttribute("data-paper", theme);
    el.themeBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.paper === theme);
    });
  }

  function syncSoundUI() {
    const on = window.FolioAudio ? window.FolioAudio.isEnabled() : false;
    el.soundToggleBtn.classList.toggle("active", on);
    el.soundIconOn.classList.toggle("hidden", !on);
    el.soundIconOff.classList.toggle("hidden", on);
    if (el.mssSoundToggle) {
      el.mssSoundToggle.classList.toggle("active", on);
      el.mssSoundToggle.textContent = on ? "An" : "Aus";
    }
  }

  function closeMobileSettings() {
    if (!el.settingsSheet) return;
    el.settingsSheet.classList.add("hidden");
    el.settingsBtn?.classList.remove("active");
    el.settingsBtn?.setAttribute("aria-expanded", "false");
  }

  function toggleMobileSettings() {
    if (!el.settingsSheet) return;
    const isHidden = el.settingsSheet.classList.contains("hidden");
    if (isHidden) {
      el.view.classList.remove("chrome-hidden");
      closeThumbsDrawer();
      el.settingsSheet.classList.remove("hidden");
      el.settingsBtn?.classList.add("active");
      el.settingsBtn?.setAttribute("aria-expanded", "true");
    } else {
      closeMobileSettings();
    }
  }

  function toggleMobileChrome() {
    if (el.settingsSheet && !el.settingsSheet.classList.contains("hidden")) {
      closeMobileSettings();
      return;
    }
    el.view.classList.toggle("chrome-hidden");
  }

  /* ---------- Zoom ---------- */
  function applyZoom(newZoom) {
    const clamped = Math.max(0.75, Math.min(2.5, Math.round(newZoom * 100) / 100));
    state.zoom = clamped;
    el.zoomLayer.style.transform = `scale(${clamped})`;
    const pctText = `${Math.round(clamped * 100)}%`;
    el.zoomResetBtn.textContent = pctText;
    if (el.mssZoomReset) el.mssZoomReset.textContent = pctText;
    el.viewport.classList.toggle("zoomed", clamped > 1.02);

    // Re-render current visible pages crisper when zooming in past 130%
    if (clamped >= 1.3 && state.pdfDoc) {
      if (state.mode === "single" && state.singleEngine) {
        state.singleEngine.refreshHighRes();
      } else {
        renderAroundDouble(state.currentPageIndex, true);
      }
    }
  }

  /* ---------- Layout Sizing for Desktop, Tablet & Smartphone ---------- */
  function isPhoneViewport() {
    const shortSide = Math.min(window.innerWidth, window.innerHeight);
    return shortSide <= 540 || window.innerWidth <= 600;
  }

  function computePageDimensions() {
    const rect = el.viewport.getBoundingClientRect();
    state.lastViewportW = Math.round(rect.width);
    state.lastViewportH = Math.round(rect.height);

    const isPhone = isPhoneViewport();
    const isPhoneLandscape = isPhone && window.innerWidth > window.innerHeight;
    el.view.setAttribute("data-phone", isPhone ? "true" : "false");
    el.view.setAttribute("data-phone-landscape", isPhoneLandscape ? "true" : "false");

    const isNarrow =
      isPhone ||
      window.innerWidth < 820 ||
      (window.innerHeight > window.innerWidth * 1.15 && window.innerWidth < 1024);

    if (isPhone || state.numPages <= 1) {
      state.mode = "single";
    } else if (!state.manualMode) {
      state.mode = isNarrow ? "single" : "double";
    }

    el.modeDoubleBtn.disabled = isPhone || state.numPages <= 1;
    el.modeDoubleBtn.classList.toggle("active", state.mode === "double");
    el.modeSingleBtn.classList.toggle("active", state.mode === "single");

    const isSingle = state.mode === "single";
    let horizPad;
    let vertPad;
    if (isPhone) {
      horizPad = isPhoneLandscape ? 28 : 16;
      vertPad = isPhoneLandscape ? 12 : 18;
    } else {
      horizPad = window.innerWidth < 720 ? (isSingle ? 44 : 28) : isSingle ? 152 : 132;
      vertPad = isSingle ? 38 : 32;
    }

    const minAvailW = isPhone ? 140 : 240;
    const minAvailH = isPhone ? 150 : 300;
    const availW = Math.max(minAvailW, rect.width - horizPad);
    const availH = Math.max(minAvailH, rect.height - vertPad);

    const spreadFactor = isSingle ? 1 : 2;
    const maxSingleW = availW / spreadFactor;

    let pageH = availH;
    let pageW = pageH * state.pageAspect;
    if (pageW > maxSingleW) {
      pageW = maxSingleW;
      pageH = pageW / state.pageAspect;
    }

    const minPageW = isPhone ? 120 : 210;
    const minPageH = isPhone ? 150 : 290;
    state.pageWidth = Math.max(minPageW, Math.floor(pageW));
    state.pageHeight = Math.max(minPageH, Math.floor(pageH));
  }

  /* ---------- Single-Page High-DPI Offscreen LRU Cache ---------- */
  function clearSingleCache() {
    state.spCache.clear();
    state.spInFlight.clear();
  }

  function getTargetSingleDpiScale(forceHighRes = false) {
    const dpr = Math.min(window.devicePixelRatio || 1, forceHighRes ? 2.5 : 2.0);
    const zoomBoost = forceHighRes || state.zoom >= 1.3 ? Math.min(Math.max(state.zoom, 1), 1.85) : 1;
    return dpr * zoomBoost;
  }

  function getCachedSingleCanvas(pageIndex, minDpiScale = 0) {
    const entry = state.spCache.get(pageIndex);
    if (!entry) return null;
    if (entry.pageWidth !== state.pageWidth) return null;
    if (minDpiScale > 0 && entry.dpiScale < minDpiScale * 0.92) return null;
    // Touch LRU
    state.spCache.delete(pageIndex);
    state.spCache.set(pageIndex, entry);
    return entry.canvas;
  }

  function evictSingleCacheIfNeeded(centerIdx) {
    if (state.spCache.size <= SINGLE_CACHE_MAX) return;
    const keep = new Set([centerIdx, centerIdx - 1, centerIdx + 1]);
    for (const key of state.spCache.keys()) {
      if (state.spCache.size <= SINGLE_CACHE_MAX) break;
      if (!keep.has(key)) {
        state.spCache.delete(key);
      }
    }
  }

  function renderSingleOffscreen(pageIndex, forceHighRes = false) {
    if (!state.pdfDoc || pageIndex < 0 || pageIndex >= state.numPages) {
      return Promise.resolve(null);
    }

    const gen = state.engineGen;
    const targetPageWidth = state.pageWidth;
    const targetDpiScale = getTargetSingleDpiScale(forceHighRes);

    const existing = getCachedSingleCanvas(pageIndex, targetDpiScale);
    if (existing) {
      return Promise.resolve(existing);
    }

    const flightKey = `${gen}:${pageIndex}:${targetPageWidth}:${Math.round(targetDpiScale * 100)}`;
    if (state.spInFlight.has(flightKey)) {
      return state.spInFlight.get(flightKey);
    }

    const task = (async () => {
      try {
        const pdfPage = await state.pdfDoc.getPage(pageIndex + 1);
        if (gen !== state.engineGen || !state.isOpen) return null;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const scale = (targetPageWidth / baseViewport.width) * targetDpiScale;
        const viewport = pdfPage.getViewport({ scale });

        const offscreen = document.createElement("canvas");
        offscreen.width = Math.max(1, Math.floor(viewport.width));
        offscreen.height = Math.max(1, Math.floor(viewport.height));

        const ctx = offscreen.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, offscreen.width, offscreen.height);

        await pdfPage.render({
          canvasContext: ctx,
          viewport,
        }).promise;

        if (gen !== state.engineGen || !state.isOpen || state.pageWidth !== targetPageWidth) {
          return null;
        }

        state.spCache.delete(pageIndex);
        state.spCache.set(pageIndex, {
          canvas: offscreen,
          dpiScale: targetDpiScale,
          pageWidth: targetPageWidth,
        });
        evictSingleCacheIfNeeded(state.currentPageIndex);

        return offscreen;
      } catch (err) {
        if (gen === state.engineGen && state.isOpen) {
          console.error("Fehler beim Rendern der Einzelseite", pageIndex + 1, err);
        }
        return null;
      } finally {
        state.spInFlight.delete(flightKey);
      }
    })();

    state.spInFlight.set(flightKey, task);
    return task;
  }

  async function preloadSinglePages(centerIdx, forceHighRes = false) {
    const gen = state.engineGen;
    if (!state.pdfDoc || !state.isOpen || state.mode !== "single") return;

    // Priority 1: Current page
    await renderSingleOffscreen(centerIdx, forceHighRes);
    if (gen !== state.engineGen || !state.isOpen) return;

    // Priority 2: Immediate neighbors (next & prev ready for zero-flicker turns!)
    const immediate = [centerIdx + 1, centerIdx - 1].filter((i) => i >= 0 && i < state.numPages);
    await Promise.all(immediate.map((i) => renderSingleOffscreen(i, forceHighRes)));
    if (gen !== state.engineGen || !state.isOpen) return;

    // Priority 3: Pre-warm nearby pages sequentially in background
    const nearby = [centerIdx + 2, centerIdx - 2, centerIdx + 3, centerIdx + 4, centerIdx - 3].filter(
      (i) => i >= 0 && i < state.numPages
    );
    for (const idx of nearby) {
      if (gen !== state.engineGen || !state.isOpen || state.mode !== "single") break;
      await renderSingleOffscreen(idx, false);
    }
  }

  function blitCanvas(targetCanvas, sourceCanvas) {
    if (!targetCanvas || !sourceCanvas) return;
    if (targetCanvas.width !== sourceCanvas.width || targetCanvas.height !== sourceCanvas.height) {
      targetCanvas.width = sourceCanvas.width;
      targetCanvas.height = sourceCanvas.height;
    }
    const ctx = targetCanvas.getContext("2d", { alpha: false });
    ctx.drawImage(sourceCanvas, 0, 0);
  }

  function clearCanvasToPaper(targetCanvas) {
    if (!targetCanvas) return;
    const w = Math.max(1, state.pageWidth);
    const h = Math.max(1, state.pageHeight);
    if (targetCanvas.width !== w || targetCanvas.height !== h) {
      targetCanvas.width = w;
      targetCanvas.height = h;
    }
    const ctx = targetCanvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#fffefb";
    ctx.fillRect(0, 0, w, h);
  }

  /* ==========================================================================
     CUSTOM 3D SINGLE-PAGE BOOK-TURN ENGINE ("Einzel" Mode)
     ========================================================================== */
  function createSinglePageEngine(startIndex) {
    const gen = state.engineGen;
    let destroyed = false;
    let currentIdx = clamp(startIndex, 0, Math.max(0, state.numPages - 1));

    // Active turn state (drag or animated)
    let turn = null;
    // Active pointer gesture state
    let drag = null;

    el.mount.classList.add("mode-single");

    // Build tactile 3D single-page DOM stage
    const stage = document.createElement("div");
    stage.className = "sp-stage";
    stage.style.setProperty("--sp-w", `${state.pageWidth}px`);
    stage.style.setProperty("--sp-h", `${state.pageHeight}px`);

    stage.innerHTML = `
      <div class="sp-book-shell">
        <div class="sp-stack-left" aria-hidden="true"></div>
        <div class="sp-stack-right" aria-hidden="true"></div>
        <div class="sp-stack-bottom" aria-hidden="true"></div>

        <div class="sp-sheet sp-under-page">
          <canvas class="sp-under-canvas"></canvas>
          <div class="sp-spine-crease" aria-hidden="true"></div>
          <div class="sp-cast-shadow" aria-hidden="true"></div>
          <div class="sp-loading-pill hidden">Seite wird geladen…</div>
        </div>

        <div class="sp-sheet sp-base-page">
          <canvas class="sp-base-canvas"></canvas>
          <div class="sp-spine-crease" aria-hidden="true"></div>
          <div class="sp-loading-pill hidden">Seite wird geladen…</div>
        </div>

        <div class="sp-turn-leaf" style="--flip-progress: 0;">
          <div class="sp-leaf-face sp-leaf-front">
            <canvas class="sp-leaf-front-canvas"></canvas>
            <div class="sp-spine-crease" aria-hidden="true"></div>
            <div class="sp-leaf-sheen" aria-hidden="true"></div>
            <div class="sp-leaf-edge-shade" aria-hidden="true"></div>
          </div>
          <div class="sp-leaf-face sp-leaf-back">
            <canvas class="sp-leaf-back-canvas"></canvas>
            <div class="sp-leaf-back-tint" aria-hidden="true"></div>
            <div class="sp-leaf-back-sheen" aria-hidden="true"></div>
            <div class="sp-spine-crease sp-spine-crease-back" aria-hidden="true"></div>
          </div>
        </div>

        <div class="sp-corner-peel sp-corner-peel-right" aria-hidden="true"></div>
        <div class="sp-corner-peel sp-corner-peel-left" aria-hidden="true"></div>
      </div>
    `;

    el.mount.appendChild(stage);

    const shell = stage.querySelector(".sp-book-shell");
    const stackLeft = stage.querySelector(".sp-stack-left");
    const stackRight = stage.querySelector(".sp-stack-right");
    const underPage = stage.querySelector(".sp-under-page");
    const underCanvas = stage.querySelector(".sp-under-canvas");
    const underPill = underPage.querySelector(".sp-loading-pill");
    const basePage = stage.querySelector(".sp-base-page");
    const baseCanvas = stage.querySelector(".sp-base-canvas");
    const basePill = basePage.querySelector(".sp-loading-pill");
    const turnLeaf = stage.querySelector(".sp-turn-leaf");
    const leafFrontCanvas = stage.querySelector(".sp-leaf-front-canvas");
    const leafBackCanvas = stage.querySelector(".sp-leaf-back-canvas");

    function updateBookGeometry(idx) {
      const remaining = Math.max(0, state.numPages - 1 - idx);
      const passed = Math.max(0, idx);

      const rightPx =
        remaining === 0 ? 0 : Math.min(13, Math.max(3, Math.round(Math.min(remaining, 26) * 0.5)));
      const leftPx =
        passed === 0 ? 0 : Math.min(11, Math.max(2, Math.round(Math.min(passed, 24) * 0.45)));

      stage.style.setProperty("--sp-right-stack", `${rightPx}px`);
      stage.style.setProperty("--sp-left-stack", `${leftPx}px`);
      stackRight.classList.toggle("is-empty", rightPx === 0);
      stackLeft.classList.toggle("is-empty", leftPx === 0);

      shell.classList.toggle("can-next", idx < state.numPages - 1);
      shell.classList.toggle("can-prev", idx > 0);
    }

    function paintLayer(canvasEl, pageIdx, pillEl = null, forceHighRes = false) {
      canvasEl.dataset.boundPage = String(pageIdx);
      const targetDpi = getTargetSingleDpiScale(forceHighRes);
      const crispCached = getCachedSingleCanvas(pageIndexSafe(pageIdx), targetDpi);

      if (crispCached) {
        blitCanvas(canvasEl, crispCached);
        if (pillEl) pillEl.classList.add("hidden");
        return;
      }

      // If a lower-DPI cached copy exists (e.g. just zoomed in), paint it immediately with zero flicker
      const anyCached = getCachedSingleCanvas(pageIndexSafe(pageIdx), 0);
      if (anyCached) {
        blitCanvas(canvasEl, anyCached);
        if (pillEl) pillEl.classList.add("hidden");
      } else {
        clearCanvasToPaper(canvasEl);
        if (pillEl) pillEl.classList.remove("hidden");
      }

      renderSingleOffscreen(pageIdx, forceHighRes || state.zoom >= 1.3).then((offscreen) => {
        if (destroyed || gen !== state.engineGen || !offscreen) return;
        if (canvasEl.dataset.boundPage === String(pageIdx)) {
          blitCanvas(canvasEl, offscreen);
          if (pillEl) pillEl.classList.add("hidden");
        }
      });
    }

    function pageIndexSafe(idx) {
      return clamp(idx, 0, Math.max(0, state.numPages - 1));
    }

    function clearHoverPeels() {
      shell.classList.remove("hover-next", "hover-prev");
    }

    function prepareTurnLayers(direction, fromIndex, toIndex) {
      const leafPageIdx = direction === "next" ? fromIndex : toIndex;
      const underPageIdx = direction === "next" ? toIndex : fromIndex;

      paintLayer(leafFrontCanvas, leafPageIdx, null, false);
      paintLayer(leafBackCanvas, leafPageIdx, null, false);
      paintLayer(underCanvas, underPageIdx, underPill, false);

      clearHoverPeels();
      shell.classList.add("is-turning");
      turnLeaf.style.visibility = "visible";
    }

    function applyTurnFrame(direction, rawProgress) {
      const p = clamp(rawProgress, 0, 1);
      // u = leaf openness angle fraction: 0 = flat on right (0°), 1 = turned over left (-172°)
      const u = direction === "next" ? p : 1 - p;
      const angle = -172 * u;
      const bend = Math.sin(Math.PI * u);

      // Cast drop shadow sweeps leftward across the revealed page and fades out smoothly past 90°
      const castOpacity = u < 0.72 ? Math.sin((u / 0.72) * Math.PI) * 0.58 : 0;
      const castStop = clamp((1 - u * 1.18) * 100, 10, 100);

      // Dynamic moving specular sheen & oblique shading on front and back paper faces
      const frontSheenPos = 18 + u * 84;
      const frontShade = u < 0.55 ? (u / 0.55) * 0.3 : 0.3;
      const backShade = u > 0.45 ? (1 - (u - 0.45) / 0.55) * 0.32 : 0.32;

      // Soft tuck-away opacity fade as the leaf swings past -151° into the left stack
      const leafOpacity = u > 0.88 ? Math.max(0, 1 - (u - 0.88) / 0.12) : 1;

      turnLeaf.style.setProperty("--flip-progress", p.toFixed(4));
      turnLeaf.style.setProperty("--leaf-u", u.toFixed(4));
      turnLeaf.style.setProperty("--leaf-bend", bend.toFixed(4));
      turnLeaf.style.setProperty("--front-sheen-pos", `${frontSheenPos.toFixed(1)}%`);
      turnLeaf.style.setProperty("--front-shade", frontShade.toFixed(3));
      turnLeaf.style.setProperty("--back-shade", backShade.toFixed(3));
      turnLeaf.style.transform = `rotateY(${angle.toFixed(2)}deg) translateZ(1px)`;
      turnLeaf.style.opacity = leafOpacity.toFixed(3);

      underPage.style.setProperty("--cast-opacity", castOpacity.toFixed(3));
      underPage.style.setProperty("--cast-stop", `${castStop.toFixed(1)}%`);
    }

    function finishTurn(commit) {
      if (!turn) return;
      if (turn.rafId !== null) {
        cancelAnimationFrame(turn.rafId);
      }

      const finalIndex = commit ? turn.toIndex : turn.fromIndex;
      turn = null;
      currentIdx = finalIndex;

      paintLayer(baseCanvas, currentIdx, basePill, false);

      shell.classList.remove("is-turning", "is-dragging");
      turnLeaf.style.visibility = "hidden";
      turnLeaf.style.opacity = "0";
      turnLeaf.style.transform = "rotateY(0deg)";
      underPage.style.setProperty("--cast-opacity", "0");

      updateBookGeometry(currentIdx);

      if (commit && !destroyed) {
        onPageChanged(currentIdx, true);
      }
    }

    function settleInFlightTurn() {
      if (!turn) return;
      if (turn.phase === "animating") {
        finishTurn(turn.committing);
      } else {
        finishTurn(turn.progress >= 0.22);
      }
    }

    function startAnimation(targetProgress, durationMs, commit) {
      if (!turn || destroyed) return;
      if (turn.rafId !== null) {
        cancelAnimationFrame(turn.rafId);
        turn.rafId = null;
      }

      turn.phase = "animating";
      turn.committing = commit;

      if (commit && !turn.soundPlayed) {
        turn.soundPlayed = true;
        const isHard = turn.toIndex === 0 || turn.toIndex === state.numPages - 1;
        if (window.FolioAudio) {
          window.FolioAudio.playPageFlip(isHard);
        }
      }

      const startProgress = turn.progress;
      const delta = targetProgress - startProgress;
      const safeDuration = Math.max(90, durationMs);
      const startTime = performance.now();

      function step(now) {
        if (destroyed || !turn) return;
        const elapsed = now - startTime;
        const t = clamp(elapsed / safeDuration, 0, 1);
        // Smooth cubic-out deceleration for natural settling paper feel
        const eased = 1 - Math.pow(1 - t, 3);
        turn.progress = startProgress + delta * eased;
        applyTurnFrame(turn.direction, turn.progress);

        if (t < 1) {
          turn.rafId = requestAnimationFrame(step);
        } else {
          turn.rafId = null;
          finishTurn(commit);
        }
      }

      turn.rafId = requestAnimationFrame(step);
    }

    function animateTurn(direction) {
      if (destroyed) return;
      settleInFlightTurn();

      const toIndex = direction === "next" ? currentIdx + 1 : currentIdx - 1;
      if (toIndex < 0 || toIndex >= state.numPages) return;

      el.gestureHint.classList.add("faded");

      turn = {
        direction,
        fromIndex: currentIdx,
        toIndex,
        progress: 0,
        phase: "animating",
        committing: true,
        rafId: null,
        soundPlayed: false,
      };

      prepareTurnLayers(direction, currentIdx, toIndex);
      applyTurnFrame(direction, 0);
      startAnimation(1, 460, true);
    }

    function jumpTo(targetIndex, animated = true) {
      if (destroyed) return;
      const idx = clamp(targetIndex, 0, Math.max(0, state.numPages - 1));

      if (animated && !turn) {
        if (idx === currentIdx + 1) {
          animateTurn("next");
          return;
        }
        if (idx === currentIdx - 1) {
          animateTurn("prev");
          return;
        }
      }

      // Instant jump: cleanly discard any active turn and land directly on target page
      if (turn) {
        if (turn.rafId !== null) cancelAnimationFrame(turn.rafId);
        turn = null;
      }
      drag = null;

      currentIdx = idx;
      shell.classList.remove("is-turning", "is-dragging");
      clearHoverPeels();
      turnLeaf.style.visibility = "hidden";
      turnLeaf.style.opacity = "0";
      turnLeaf.style.transform = "rotateY(0deg)";
      underPage.style.setProperty("--cast-opacity", "0");

      paintLayer(baseCanvas, currentIdx, basePill, false);
      updateBookGeometry(currentIdx);
      onPageChanged(currentIdx, true);
    }

    /* ---------- Pointer Drag / Swipe / Edge-Tap Ergonomics ---------- */
    function onPointerDown(e) {
      if (destroyed) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // Yield pointer gestures to scrolling/panning when zoomed in
      if (state.zoom > 1.05) return;
      // Ignore secondary simultaneous touch points
      if (drag && drag.pointerId !== e.pointerId) return;

      // If an animation is already finishing, settle it cleanly so rapid gestures never jam
      if (turn) {
        settleInFlightTurn();
      }

      const rect = shell.getBoundingClientRect();
      if (rect.width <= 0) return;

      const relX = clamp((e.clientX - rect.left) / rect.width, 0, 1);
      const now = performance.now();

      drag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        startTime: now,
        relX,
        width: rect.width,
        engaged: false,
        direction: null,
        samples: [{ x: e.clientX, t: now }],
      };

      try {
        shell.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture issues on synthetic pointers
      }
    }

    function updateHoverPeel(e) {
      if (destroyed || drag || turn || state.zoom > 1.05 || e.pointerType !== "mouse") {
        return;
      }
      const rect = shell.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const relX = (e.clientX - rect.left) / rect.width;
      const relY = (e.clientY - rect.top) / rect.height;

      if (relX >= 0.74 && currentIdx < state.numPages - 1) {
        const cornerDist = Math.hypot(1 - relX, 1 - relY);
        const peelPx = Math.round(clamp(46 - cornerDist * 36, 22, 44));
        shell.style.setProperty("--peel-size", `${peelPx}px`);
        shell.classList.add("hover-next");
        shell.classList.remove("hover-prev");
      } else if (relX <= 0.26 && currentIdx > 0) {
        const cornerDist = Math.hypot(relX, 1 - relY);
        const peelPx = Math.round(clamp(46 - cornerDist * 36, 22, 44));
        shell.style.setProperty("--peel-size", `${peelPx}px`);
        shell.classList.add("hover-prev");
        shell.classList.remove("hover-next");
      } else {
        clearHoverPeels();
      }
    }

    function onPointerMove(e) {
      if (destroyed) return;

      if (!drag) {
        updateHoverPeel(e);
        return;
      }
      if (e.pointerId !== drag.pointerId) return;

      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const now = performance.now();

      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      drag.samples.push({ x: e.clientX, t: now });
      while (drag.samples.length > 2 && now - drag.samples[0].t > 95) {
        drag.samples.shift();
      }

      if (!drag.engaged) {
        if (Math.abs(dx) < 8) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.25) {
          // Vertical gesture — do not hijack into horizontal page turn
          return;
        }

        const dir = dx < 0 ? "next" : "prev";
        const toIndex = dir === "next" ? currentIdx + 1 : currentIdx - 1;
        if (toIndex < 0 || toIndex >= state.numPages) {
          return;
        }

        drag.engaged = true;
        drag.direction = dir;
        el.gestureHint.classList.add("faded");
        shell.classList.add("is-dragging");

        turn = {
          direction: dir,
          fromIndex: currentIdx,
          toIndex,
          progress: 0,
          phase: "drag",
          committing: false,
          rafId: null,
          soundPlayed: false,
        };
        prepareTurnLayers(dir, currentIdx, toIndex);
      }

      if (drag.engaged && turn) {
        const dragSpan = Math.max(150, drag.width * 0.78);
        const signedTravel = drag.direction === "next" ? -dx : dx;
        const progress = clamp(signedTravel / dragSpan, 0, 0.995);
        turn.progress = progress;
        applyTurnFrame(turn.direction, progress);
      }
    }

    function endPointerGesture(e, cancelled = false) {
      if (!drag || e.pointerId !== drag.pointerId) return;

      const finishedDrag = drag;
      drag = null;

      try {
        if (shell.hasPointerCapture(e.pointerId)) {
          shell.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }

      shell.classList.remove("is-dragging");

      if (!finishedDrag.engaged) {
        if (cancelled) return;
        const totalDist = Math.hypot(
          finishedDrag.lastX - finishedDrag.startX,
          finishedDrag.lastY - finishedDrag.startY
        );
        const elapsed = performance.now() - finishedDrag.startTime;

        // Short tap/click on outer 22% edges turns forward/backward; center tap on phone toggles chrome
        if (totalDist < 12 && elapsed < 420) {
          if (finishedDrag.relX >= 0.78 && currentIdx < state.numPages - 1) {
            animateTurn("next");
          } else if (finishedDrag.relX <= 0.22 && currentIdx > 0) {
            animateTurn("prev");
          } else if (isPhoneViewport()) {
            toggleMobileChrome();
          }
        }
        return;
      }

      if (!turn) return;

      if (cancelled) {
        startAnimation(0, 220, false);
        return;
      }

      // Compute flick velocity from recent samples (px/ms)
      let vx = 0;
      if (finishedDrag.samples.length >= 2) {
        const first = finishedDrag.samples[0];
        const last = finishedDrag.samples[finishedDrag.samples.length - 1];
        const dt = Math.max(1, last.t - first.t);
        vx = (last.x - first.x) / dt;
      }
      const velTowardTarget = finishedDrag.direction === "next" ? -vx : vx;

      const shouldCommit = turn.progress >= 0.22 || (velTowardTarget >= 0.42 && turn.progress >= 0.04);

      if (shouldCommit) {
        const speedBoost = clamp(velTowardTarget * 110, 0, 170);
        const dur = clamp(Math.round((1 - turn.progress) * 460 - speedBoost), 160, 460);
        startAnimation(1, dur, true);
      } else if (turn.progress <= 0.004) {
        finishTurn(false);
      } else {
        const dur = clamp(Math.round(turn.progress * 320 + 95), 140, 300);
        startAnimation(0, dur, false);
      }
    }

    function onPointerUp(e) {
      endPointerGesture(e, false);
    }

    function onPointerCancel(e) {
      endPointerGesture(e, true);
    }

    function onPointerLeave() {
      if (!drag) {
        clearHoverPeels();
      }
    }

    shell.addEventListener("pointerdown", onPointerDown);
    shell.addEventListener("pointermove", onPointerMove);
    shell.addEventListener("pointerup", onPointerUp);
    shell.addEventListener("pointercancel", onPointerCancel);
    shell.addEventListener("pointerleave", onPointerLeave);

    // Paint initial page immediately & set paper stacks
    paintLayer(baseCanvas, currentIdx, basePill, false);
    updateBookGeometry(currentIdx);

    return {
      flipNext() {
        animateTurn("next");
      },
      flipPrev() {
        animateTurn("prev");
      },
      jumpTo,
      refreshHighRes() {
        if (destroyed) return;
        paintLayer(baseCanvas, currentIdx, basePill, true);
        preloadSinglePages(currentIdx, true);
      },
      getCurrentIndex() {
        return currentIdx;
      },
      getPendingCommitIndex() {
        if (turn && turn.phase === "animating" && turn.committing) {
          return turn.toIndex;
        }
        return currentIdx;
      },
      destroy() {
        destroyed = true;
        if (turn && turn.rafId !== null) {
          cancelAnimationFrame(turn.rafId);
        }
        turn = null;
        drag = null;
        shell.removeEventListener("pointerdown", onPointerDown);
        shell.removeEventListener("pointermove", onPointerMove);
        shell.removeEventListener("pointerup", onPointerUp);
        shell.removeEventListener("pointercancel", onPointerCancel);
        shell.removeEventListener("pointerleave", onPointerLeave);
        el.mount.classList.remove("mode-single");
      },
    };
  }

  /* ==========================================================================
     ENGINE LIFECYCLE (Clean Teardown & Mode Switching)
     ========================================================================== */
  function destroyBookEngine() {
    // Preserve intended target page if switching modes mid-animation
    if (state.singleEngine) {
      state.currentPageIndex = state.singleEngine.getPendingCommitIndex();
      try {
        state.singleEngine.destroy();
      } catch {
        // Ignore teardown errors
      }
      state.singleEngine = null;
    }

    if (state.pageFlip) {
      try {
        state.pageFlip.destroy();
      } catch {
        // Ignore teardown errors
      }
      state.pageFlip = null;
    }

    state.engineGen += 1;
    el.mount.classList.remove("mode-single");
    el.mount.innerHTML = "";
    state.renderedPages.clear();
    state.renderingPages.clear();
  }

  async function buildFlipbook(startIndex) {
    destroyBookEngine();
    const gen = state.engineGen;
    const prevPageWidth = state.pageWidth;
    computePageDimensions();

    // Invalidate offscreen canvas cache only when pageWidth actually changes
    if (prevPageWidth !== state.pageWidth) {
      clearSingleCache();
    }

    const safeStart = clamp(startIndex, 0, Math.max(0, state.numPages - 1));
    state.currentPageIndex = safeStart;

    if (state.mode === "single") {
      // Mount dedicated custom 3D Single-Page Book-Turn Engine
      state.singleEngine = createSinglePageEngine(safeStart);
      onPageChanged(safeStart, false);
      // Wait for the visible page so there is zero blank flash, then warm neighbors in background
      await renderSingleOffscreen(safeStart, state.zoom >= 1.3);
      if (gen !== state.engineGen || !state.isOpen) return;
      preloadSinglePages(safeStart, state.zoom >= 1.3);
      return;
    }

    // Mount Double-Page Spread ("Buch") using StPageFlip (strictly landscape spread mode!)
    const showCover = state.numPages > 2;
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < state.numPages; i++) {
      const pageDiv = document.createElement("div");
      const isCover = i === 0 || (i === state.numPages - 1 && state.numPages > 2);
      pageDiv.className = `flip-page${isCover ? " page-cover" : ""}`;
      pageDiv.dataset.pageIndex = String(i);
      pageDiv.dataset.density = isCover ? "hard" : "soft";
      pageDiv.style.width = `${state.pageWidth}px`;
      pageDiv.style.height = `${state.pageHeight}px`;

      const canvas = document.createElement("canvas");
      canvas.className = "flip-page-canvas";
      canvas.width = state.pageWidth;
      canvas.height = state.pageHeight;

      const placeholder = document.createElement("div");
      placeholder.className = "page-placeholder";
      placeholder.textContent = `Seite ${i + 1}…`;

      const gutter = document.createElement("div");
      gutter.className = "gutter-shadow";

      pageDiv.appendChild(canvas);
      pageDiv.appendChild(placeholder);
      pageDiv.appendChild(gutter);
      fragment.appendChild(pageDiv);
    }

    const bookRoot = document.createElement("div");
    bookRoot.className = "flipbook-inner";
    bookRoot.appendChild(fragment);
    el.mount.appendChild(bookRoot);

    const pageFlip = new window.St.PageFlip(bookRoot, {
      width: state.pageWidth,
      height: state.pageHeight,
      size: "fixed",
      minWidth: 210,
      maxWidth: 1100,
      minHeight: 290,
      maxHeight: 1400,
      showCover,
      usePortrait: false,
      drawShadow: true,
      maxShadowOpacity: 0.55,
      flippingTime: 720,
      showPageCorners: true,
      startPage: safeStart,
      mobileScrollSupport: false,
      swipeDistance: 24,
      clickEventForward: false,
      useMouseEvents: true,
      autoSize: true,
    });

    const pages = bookRoot.querySelectorAll(".flip-page");
    pageFlip.loadFromHTML(pages);

    pageFlip.on("flip", (evt) => {
      if (gen !== state.engineGen || !state.isOpen) return;
      const idx = typeof evt.data === "number" ? evt.data : pageFlip.getCurrentPageIndex();
      const isHard = idx === 0 || idx === state.numPages - 1;
      if (window.FolioAudio) {
        window.FolioAudio.playPageFlip(isHard);
      }
      el.gestureHint.classList.add("faded");
      onPageChanged(idx, true);
    });

    pageFlip.on("changeState", (evt) => {
      if (gen !== state.engineGen || !state.isOpen) return;
      if (evt.data === "user_fold") {
        el.gestureHint.classList.add("faded");
      }
    });

    state.pageFlip = pageFlip;
    state.currentPageIndex = safeStart;
    onPageChanged(safeStart, false);

    // Render immediately visible spread first, then preload nearby pages in background
    const immediate = [safeStart, safeStart + 1, safeStart - 1].filter(
      (i) => i >= 0 && i < state.numPages
    );
    await Promise.all(immediate.map((i) => renderPdfPageDouble(i, state.zoom >= 1.3)));
    if (gen !== state.engineGen || !state.isOpen) return;
    renderAroundDouble(safeStart, false);
  }

  /* ---------- Crisp High-DPI PDF.js Rendering (Double-Page "Buch" Mode) ---------- */
  async function renderPdfPageDouble(pageIndex, forceHighRes = false) {
    const gen = state.engineGen;
    if (!state.pdfDoc || pageIndex < 0 || pageIndex >= state.numPages) return;
    if (state.mode !== "double") return;
    if (!forceHighRes && state.renderedPages.has(pageIndex)) return;
    if (state.renderingPages.has(pageIndex)) return;

    const pageEl = el.mount.querySelector(`.flip-page[data-page-index="${pageIndex}"]`);
    if (!pageEl) return;
    const canvas = pageEl.querySelector("canvas");
    if (!canvas) return;

    state.renderingPages.add(pageIndex);
    try {
      const pdfPage = await state.pdfDoc.getPage(pageIndex + 1);
      if (gen !== state.engineGen || !state.isOpen || state.mode !== "double") return;

      const baseViewport = pdfPage.getViewport({ scale: 1 });
      const dpr = Math.min(window.devicePixelRatio || 1, forceHighRes ? 2.5 : 1.9);
      const zoomBoost = forceHighRes ? Math.min(state.zoom, 1.8) : 1;
      const scale = (state.pageWidth / baseViewport.width) * dpr * zoomBoost;
      const viewport = pdfPage.getViewport({ scale });

      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await pdfPage.render({
        canvasContext: ctx,
        viewport,
      }).promise;

      if (gen !== state.engineGen || !state.isOpen) return;
      pageEl.classList.add("rendered");
      state.renderedPages.add(pageIndex);
    } catch (err) {
      if (gen === state.engineGen && state.isOpen) {
        console.error("Fehler beim Rendern der PDF-Seite", pageIndex + 1, err);
      }
    } finally {
      state.renderingPages.delete(pageIndex);
    }
  }

  async function renderAroundDouble(centerIdx, forceHighRes = false) {
    const gen = state.engineGen;
    if (state.mode !== "double") return;

    // Immediately render the currently visible spread
    const immediate = [centerIdx, centerIdx + 1, centerIdx - 1].filter(
      (i) => i >= 0 && i < state.numPages
    );
    await Promise.all(immediate.map((i) => renderPdfPageDouble(i, forceHighRes)));
    if (gen !== state.engineGen || !state.isOpen) return;

    // Preload nearby pages in background so flipping feels instant
    const neighbors = [
      centerIdx + 2,
      centerIdx + 3,
      centerIdx - 2,
      centerIdx + 4,
      centerIdx + 5,
    ].filter((i) => i >= 0 && i < state.numPages);
    for (const idx of neighbors) {
      if (gen !== state.engineGen || !state.isOpen || state.mode !== "double") break;
      await renderPdfPageDouble(idx, false);
    }
  }

  /* ---------- UI Sync on Page Change ---------- */
  function getSpreadLabel(index) {
    const p = index + 1;
    if (state.mode === "single" || state.numPages <= 2) {
      return `Seite ${p} von ${state.numPages}`;
    }
    if (index === 0) {
      return `Titelblatt (Seite 1 von ${state.numPages})`;
    }
    if (index === state.numPages - 1 && state.numPages % 2 === 0) {
      return `Rückseite (Seite ${state.numPages} von ${state.numPages})`;
    }
    const leftPage = p % 2 === 0 ? p : Math.max(1, p - 1);
    const rightPage = Math.min(state.numPages, leftPage + 1);
    if (leftPage === rightPage) {
      return `Seite ${leftPage} von ${state.numPages}`;
    }
    return `Seiten ${leftPage}–${rightPage} von ${state.numPages}`;
  }

  function isAtEnd(index) {
    if (state.numPages <= 1) return true;
    if (state.mode === "single" || state.numPages <= 2) {
      return index >= state.numPages - 1;
    }
    // In double-page cover mode with odd page count, the last two pages form the final spread
    if (index >= state.numPages - 1) return true;
    if (state.numPages % 2 === 1 && index === state.numPages - 2) return true;
    return false;
  }

  function onPageChanged(index, triggerRender = true) {
    if (!state.book) return;
    state.currentPageIndex = clamp(index, 0, Math.max(0, state.numPages - 1));
    const humanPage = state.currentPageIndex + 1;

    el.subtitle.textContent = `${state.book.author || "Unbekannt"} · ${getSpreadLabel(state.currentPageIndex)}`;
    el.scrubber.value = String(humanPage);
    el.jumpInput.value = String(humanPage);

    const atStart = state.currentPageIndex <= 0;
    const atEnd = isAtEnd(state.currentPageIndex);
    el.prevBtn.disabled = atStart;
    el.barPrevBtn.disabled = atStart;
    el.firstBtn.disabled = atStart;
    el.nextBtn.disabled = atEnd;
    el.barNextBtn.disabled = atEnd;
    el.lastBtn.disabled = atEnd;

    saveBookProgress(state.book.id, {
      lastPage: humanPage,
      totalPages: state.numPages,
      lastReadAt: new Date().toISOString(),
    });

    syncBookmarksUI();
    syncActiveThumb();

    if (triggerRender) {
      if (state.mode === "single") {
        preloadSinglePages(state.currentPageIndex, state.zoom >= 1.3);
      } else {
        renderAroundDouble(state.currentPageIndex, false);
      }
    }
  }

  /* ---------- Bookmarks ---------- */
  function getCurrentBookmarks() {
    if (!state.book) return [];
    const prog = getBookProgress(state.book.id);
    return Array.isArray(prog.bookmarks) ? [...prog.bookmarks].sort((a, b) => a - b) : [];
  }

  function toggleBookmarkCurrentPage() {
    if (!state.book) return;
    const pageNum = state.currentPageIndex + 1;
    const list = getCurrentBookmarks();
    const exists = list.includes(pageNum);
    const updated = exists ? list.filter((p) => p !== pageNum) : [...list, pageNum].sort((a, b) => a - b);
    saveBookProgress(state.book.id, { bookmarks: updated });
    syncBookmarksUI();
    if (window.FolioToast) {
      window.FolioToast(
        exists ? `Lesezeichen auf Seite ${pageNum} entfernt` : `Lesezeichen auf Seite ${pageNum} gespeichert`,
        "success"
      );
    }
  }

  function syncBookmarksUI() {
    const list = getCurrentBookmarks();
    const currentPage = state.currentPageIndex + 1;
    const isBookmarked = list.includes(currentPage);

    el.bookmarkToggleBtn.classList.toggle("bookmarked", isBookmarked);
    el.bookmarkToggleBtn.title = isBookmarked
      ? `Lesezeichen von Seite ${currentPage} entfernen`
      : `Lesezeichen für Seite ${currentPage} setzen`;

    if (list.length > 0) {
      el.bookmarkCountBadge.textContent = String(list.length);
      el.bookmarkCountBadge.classList.remove("hidden");
    } else {
      el.bookmarkCountBadge.classList.add("hidden");
    }

    // Popover & Mobile Settings Sheet items
    const bookmarkHtml =
      list.length === 0
        ? `<div class="bookmark-empty">Noch keine Lesezeichen gesetzt.</div>`
        : list
            .map(
              (p) => `
          <button class="bookmark-item-btn" data-jump-page="${p}" type="button">
            <span>Seite ${p}</span>
            <span>Springen →</span>
          </button>`
            )
            .join("");
    el.bookmarksPopoverList.innerHTML = bookmarkHtml;
    if (el.mssBookmarksList) {
      el.mssBookmarksList.innerHTML = bookmarkHtml;
    }

    // Scrubber markers
    el.scrubberBookmarks.innerHTML = "";
    if (state.numPages > 1) {
      list.forEach((p) => {
        const dot = document.createElement("span");
        dot.className = "scrubber-bookmark-dot";
        dot.style.left = `${((p - 1) / (state.numPages - 1)) * 100}%`;
        el.scrubberBookmarks.appendChild(dot);
      });
    }
  }

  /* ---------- Thumbnail Drawer ---------- */
  async function openThumbsDrawer() {
    el.thumbsDrawer.classList.remove("hidden");
    el.thumbsToggleBtn.classList.add("active");
    if (!state.thumbsRendered && state.pdfDoc) {
      state.thumbsRendered = true;
      el.thumbsGrid.innerHTML = "";
      for (let p = 1; p <= state.numPages; p++) {
        const btn = document.createElement("button");
        btn.className = "thumb-item";
        btn.type = "button";
        btn.dataset.thumbPage = String(p);
        btn.innerHTML = `<canvas></canvas><span>Seite ${p}</span>`;
        btn.addEventListener("click", () => {
          jumpToPage(p);
          closeThumbsDrawer();
        });
        el.thumbsGrid.appendChild(btn);
      }
      syncActiveThumb();

      // Render thumbnails sequentially in background
      for (let p = 1; p <= state.numPages; p++) {
        if (!state.isOpen) break;
        const item = el.thumbsGrid.querySelector(`.thumb-item[data-thumb-page="${p}"]`);
        if (!item) continue;
        const canvas = item.querySelector("canvas");
        try {
          const pdfPage = await state.pdfDoc.getPage(p);
          if (!state.isOpen) break;
          const vp1 = pdfPage.getViewport({ scale: 1 });
          const scale = 140 / vp1.width;
          const viewport = pdfPage.getViewport({ scale });
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          const ctx = canvas.getContext("2d", { alpha: false });
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pdfPage.render({ canvasContext: ctx, viewport }).promise;
        } catch {
          // Ignore individual thumb render error
        }
      }
    } else {
      syncActiveThumb();
    }
  }

  function closeThumbsDrawer() {
    el.thumbsDrawer.classList.add("hidden");
    el.thumbsToggleBtn.classList.remove("active");
  }

  function syncActiveThumb() {
    const activePage = state.currentPageIndex + 1;
    el.thumbsGrid.querySelectorAll(".thumb-item").forEach((item) => {
      item.classList.toggle("active", Number(item.dataset.thumbPage) === activePage);
    });
  }

  /* ---------- Navigation Helpers ---------- */
  function flipNext() {
    if (state.mode === "single") {
      if (state.singleEngine) {
        state.singleEngine.flipNext();
      }
      return;
    }

    if (!state.pageFlip || isAtEnd(state.currentPageIndex)) return;
    try {
      if (typeof state.pageFlip.getState === "function" && state.pageFlip.getState() === "flipping") {
        return;
      }
      state.pageFlip.flipNext("bottom");
    } catch {
      // Ignore StPageFlip transient state errors
    }
  }

  function flipPrev() {
    if (state.mode === "single") {
      if (state.singleEngine) {
        state.singleEngine.flipPrev();
      }
      return;
    }

    if (!state.pageFlip || state.currentPageIndex <= 0) return;
    try {
      if (typeof state.pageFlip.getState === "function" && state.pageFlip.getState() === "flipping") {
        return;
      }
      state.pageFlip.flipPrev("bottom");
    } catch {
      // Ignore StPageFlip transient state errors
    }
  }

  function jumpToPage(pageNum, animated = true) {
    const parsed = Number(pageNum);
    if (Number.isNaN(parsed)) return;
    const idx = clamp(Math.round(parsed) - 1, 0, Math.max(0, state.numPages - 1));

    if (state.mode === "single") {
      if (state.singleEngine) {
        state.singleEngine.jumpTo(idx, animated);
      }
      return;
    }

    if (!state.pageFlip) return;
    try {
      const isFlipping =
        typeof state.pageFlip.getState === "function" && state.pageFlip.getState() === "flipping";
      if (animated && !isFlipping && Math.abs(idx - state.currentPageIndex) <= 2 && idx !== state.currentPageIndex) {
        state.pageFlip.flip(idx);
      } else {
        state.pageFlip.turnToPage(idx);
        onPageChanged(idx, true);
      }
    } catch {
      try {
        state.pageFlip.turnToPage(idx);
      } catch {
        // Ignore
      }
      onPageChanged(idx, true);
    }
  }

  /* ---------- Open & Close Reader ---------- */
  async function open(book, startPageOverride = null) {
    destroyBookEngine();
    clearSingleCache();
    clearTimeout(state.hintTimer);
    clearTimeout(state.resizeTimer);

    state.isOpen = true;
    state.book = book;
    state.manualMode = false;
    state.thumbsRendered = false;
    state.zoom = 1;

    document.body.classList.add("reader-open");
    el.view.classList.remove("hidden");
    el.view.setAttribute("aria-hidden", "false");
    el.loading.classList.remove("hidden");
    el.loadingText.textContent = `„${book.title}“ wird aufgeschlagen…`;
    el.title.textContent = book.title;
    el.subtitle.textContent = `${book.author || "Unbekannt"} · Wird geladen…`;
    el.gestureHint.classList.remove("faded");
    el.view.classList.remove("chrome-hidden");
    closeThumbsDrawer();
    closeMobileSettings();
    el.bookmarksPopover.classList.add("hidden");

    applyPaperTheme(state.paperTheme);
    applyZoom(1);
    syncSoundUI();

    try {
      const loadingTask = window.pdfjsLib.getDocument(book.fileUrl);
      const pdfDoc = await loadingTask.promise;
      if (!state.isOpen) {
        pdfDoc.destroy();
        return;
      }

      state.pdfDoc = pdfDoc;
      state.numPages = pdfDoc.numPages;

      const page1 = await pdfDoc.getPage(1);
      if (!state.isOpen) return;
      const vp1 = page1.getViewport({ scale: 1 });
      state.pageAspect = vp1.width / vp1.height;

      el.scrubber.min = "1";
      el.scrubber.max = String(state.numPages);
      el.jumpInput.min = "1";
      el.jumpInput.max = String(state.numPages);
      el.totalLabel.textContent = `/ ${state.numPages}`;

      const saved = getBookProgress(book.id);
      const targetPage =
        startPageOverride != null
          ? startPageOverride
          : saved.lastPage && saved.lastPage <= state.numPages
          ? saved.lastPage
          : 1;

      await buildFlipbook(targetPage - 1);
      if (!state.isOpen) return;
      el.loading.classList.add("hidden");

      // Automatically fade hint after 6 seconds
      state.hintTimer = setTimeout(() => {
        if (state.isOpen) el.gestureHint.classList.add("faded");
      }, 6000);
    } catch (err) {
      console.error("PDF konnte nicht geöffnet werden:", err);
      el.loadingText.textContent = "PDF konnte nicht geladen werden.";
      if (window.FolioToast) {
        window.FolioToast("Fehler beim Öffnen der PDF-Datei.", "error");
      }
      setTimeout(() => close(), 1400);
    }
  }

  function close() {
    if (!state.isOpen) return;
    state.isOpen = false;
    clearTimeout(state.hintTimer);
    clearTimeout(state.resizeTimer);
    destroyBookEngine();
    clearSingleCache();
    if (state.pdfDoc) {
      try {
        state.pdfDoc.destroy();
      } catch {
        // Ignore
      }
      state.pdfDoc = null;
    }
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    closeThumbsDrawer();
    closeMobileSettings();
    el.view.classList.remove("chrome-hidden");
    el.bookmarksPopover.classList.add("hidden");
    el.view.classList.add("hidden");
    el.view.setAttribute("aria-hidden", "true");
    document.body.classList.remove("reader-open");
  }

  /* ---------- Event Wiring ---------- */
  el.backBtn.addEventListener("click", close);
  el.prevBtn.addEventListener("click", flipPrev);
  el.nextBtn.addEventListener("click", flipNext);
  el.barPrevBtn.addEventListener("click", flipPrev);
  el.barNextBtn.addEventListener("click", flipNext);
  el.firstBtn.addEventListener("click", () => jumpToPage(1, false));
  el.lastBtn.addEventListener("click", () => jumpToPage(state.numPages, false));

  el.scrubber.addEventListener("input", (e) => {
    el.jumpInput.value = e.target.value;
  });

  el.scrubber.addEventListener("change", (e) => {
    jumpToPage(Number(e.target.value), false);
  });

  el.jumpInput.addEventListener("change", (e) => {
    jumpToPage(Number(e.target.value), false);
  });

  el.jumpInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      jumpToPage(Number(el.jumpInput.value), false);
      el.jumpInput.blur();
    }
  });

  el.modeDoubleBtn.addEventListener("click", async () => {
    if (isPhoneViewport() || state.mode === "double" || state.numPages <= 1 || !state.pdfDoc) return;
    const preservePage = state.singleEngine
      ? state.singleEngine.getPendingCommitIndex()
      : state.currentPageIndex;
    state.mode = "double";
    state.manualMode = true;
    await buildFlipbook(preservePage);
  });

  el.modeSingleBtn.addEventListener("click", async () => {
    if (state.mode === "single" || !state.pdfDoc) return;
    const preservePage = state.currentPageIndex;
    state.mode = "single";
    state.manualMode = true;
    await buildFlipbook(preservePage);
  });

  el.zoomInBtn.addEventListener("click", () => applyZoom(state.zoom + 0.15));
  el.zoomOutBtn.addEventListener("click", () => applyZoom(state.zoom - 0.15));
  el.zoomResetBtn.addEventListener("click", () => applyZoom(1));

  el.themeBtns.forEach((btn) => {
    btn.addEventListener("click", () => applyPaperTheme(btn.dataset.paper));
  });

  el.bookmarkToggleBtn.addEventListener("click", toggleBookmarkCurrentPage);
  el.bookmarkListBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    el.bookmarksPopover.classList.toggle("hidden");
  });
  el.closeBookmarksPopover.addEventListener("click", () => {
    el.bookmarksPopover.classList.add("hidden");
  });
  el.bookmarksPopoverList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-page]");
    if (btn) {
      jumpToPage(Number(btn.dataset.jumpPage), false);
      el.bookmarksPopover.classList.add("hidden");
    }
  });

  el.thumbsToggleBtn.addEventListener("click", () => {
    if (el.thumbsDrawer.classList.contains("hidden")) {
      openThumbsDrawer();
    } else {
      closeThumbsDrawer();
    }
  });
  el.thumbsCloseBtn.addEventListener("click", closeThumbsDrawer);

  el.soundToggleBtn.addEventListener("click", () => {
    if (window.FolioAudio) {
      window.FolioAudio.toggle();
      syncSoundUI();
      if (window.FolioAudio.isEnabled()) {
        window.FolioAudio.playPageFlip(false);
      }
    }
  });

  el.fullscreenBtn.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      el.view.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  // Mobile Reader Settings Sheet ("Aa") wiring
  el.settingsBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMobileSettings();
  });
  el.mssCloseBtn?.addEventListener("click", closeMobileSettings);
  el.mssZoomIn?.addEventListener("click", () => applyZoom(state.zoom + 0.15));
  el.mssZoomOut?.addEventListener("click", () => applyZoom(state.zoom - 0.15));
  el.mssZoomReset?.addEventListener("click", () => applyZoom(1));
  el.mssSoundToggle?.addEventListener("click", () => {
    if (window.FolioAudio) {
      window.FolioAudio.toggle();
      syncSoundUI();
      if (window.FolioAudio.isEnabled()) {
        window.FolioAudio.playPageFlip(false);
      }
    }
  });
  el.mssBookmarksList?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump-page]");
    if (btn) {
      jumpToPage(Number(btn.dataset.jumpPage), false);
      closeMobileSettings();
    }
  });

  // Close popovers on outside click
  document.addEventListener("click", (e) => {
    if (
      state.isOpen &&
      !el.bookmarksPopover.classList.contains("hidden") &&
      !el.bookmarksPopover.contains(e.target) &&
      !el.bookmarkListBtn.contains(e.target)
    ) {
      el.bookmarksPopover.classList.add("hidden");
    }
    if (
      state.isOpen &&
      el.settingsSheet &&
      !el.settingsSheet.classList.contains("hidden") &&
      !el.settingsSheet.contains(e.target) &&
      !el.settingsBtn?.contains(e.target)
    ) {
      closeMobileSettings();
    }
  });

  // Keyboard shortcuts while reader is open
  document.addEventListener("keydown", (e) => {
    if (!state.isOpen) return;
    if (document.activeElement === el.jumpInput) return;

    if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
      e.preventDefault();
      flipNext();
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      flipPrev();
    } else if (e.key === "Home") {
      e.preventDefault();
      jumpToPage(1, false);
    } else if (e.key === "End") {
      e.preventDefault();
      jumpToPage(state.numPages, false);
    } else if (e.key === "+" || e.key === "=") {
      applyZoom(state.zoom + 0.15);
    } else if (e.key === "-") {
      applyZoom(state.zoom - 0.15);
    } else if (e.key === "0") {
      applyZoom(1);
    } else if (e.key === "b" || e.key === "B") {
      toggleBookmarkCurrentPage();
    } else if (e.key === "Escape") {
      if (!el.thumbsDrawer.classList.contains("hidden")) {
        closeThumbsDrawer();
      } else if (!el.bookmarksPopover.classList.contains("hidden")) {
        el.bookmarksPopover.classList.add("hidden");
      } else {
        close();
      }
    }
  });

  // Responsive rebuild on window resize / tablet orientation change
  function scheduleResponsiveRebuild() {
    if (!state.isOpen || !state.pdfDoc) return;
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(() => {
      if (!state.isOpen || !state.pdfDoc) return;
      const rect = el.viewport.getBoundingClientRect();
      const dw = Math.abs(Math.round(rect.width) - state.lastViewportW);
      const dh = Math.abs(Math.round(rect.height) - state.lastViewportH);
      if (dw < 3 && dh < 3) return;
      const preservePage = state.singleEngine
        ? state.singleEngine.getPendingCommitIndex()
        : state.currentPageIndex;
      buildFlipbook(preservePage);
    }, 240);
  }

  window.addEventListener("resize", scheduleResponsiveRebuild);
  window.addEventListener("orientationchange", scheduleResponsiveRebuild);

  return {
    open,
    close,
    getBookProgress,
    readAllProgress,
    onStateChange(cb) {
      state.onStateChangeCallback = cb;
    },
    isOpen() {
      return state.isOpen;
    },
  };
})();
