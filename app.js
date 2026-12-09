/**
 * Folio Tablet-PWA — 100% statische + IndexedDB-gestützte Buchbibliothek
 * Funktioniert komplett ohne Backend (Netlify, Cloudflare Pages, GitHub Pages)
 * und speichert eigene PDF-Uploads dauerhaft & offline auf dem Tablet.
 */
(() => {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
  }

  const CATEGORIES = [
    { id: "ALL", label: "Alle Bücher", colors: ["#1b4965", "#7f3c2d", "#2d6a4f"] },
    { id: "Bauingenieurwesen", label: "Bauingenieurwesen", colors: ["#1b4965", "#0e6b74", "#7f3c2d"] },
    { id: "Lehrbücher", label: "Lehrbücher", colors: ["#5b4b8a", "#2b5b84", "#8c5a2b"] },
    { id: "Zeitschriften", label: "Zeitschriften", colors: ["#2d6a4f", "#b54b2c", "#264653"] },
    { id: "Fachliteratur", label: "Fachliteratur", colors: ["#3d5a80", "#5f4b32", "#4a6b5d"] },
    { id: "Sonstiges", label: "Sonstiges", colors: ["#6c584c", "#4b647a", "#7f6a52"] },
  ];

  const state = {
    books: [],
    activeTab: "all", // "all" | "recent" | "bookmarks" | "device"
    activeCategory: "ALL",
    searchQuery: "",
    sortBy: "featured",
    viewMode: localStorage.getItem("folio_pwa_view_mode") || "shelf",
    pendingFile: null,
    pendingPages: 1,
    coverCache: new Map(),
    coverRendering: new Set(),
    deferredInstallPrompt: null,
  };

  // DOM References
  const el = {
    topBarStats: document.getElementById("top-bar-stats"),
    pwaStatusPill: document.getElementById("pwa-status-pill"),
    pwaStatusDot: document.getElementById("pwa-status-dot"),
    pwaStatusText: document.getElementById("pwa-status-text"),
    pwaRefreshBtn: document.getElementById("pwa-refresh-btn"),
    pwaInstallBtn: document.getElementById("pwa-install-btn"),
    updateBanner: document.getElementById("update-banner"),
    updateBannerBtn: document.getElementById("update-banner-btn"),
    updateBannerDismiss: document.getElementById("update-banner-dismiss"),
    footerStorageNote: document.getElementById("footer-storage-note"),
    brandHome: document.getElementById("brand-home"),
    navPills: document.querySelectorAll(".nav-pill"),
    searchInput: document.getElementById("search-input"),
    openUploadBtn: document.getElementById("open-upload-btn"),
    heroUploadBtn: document.getElementById("hero-upload-btn"),
    heroDropzone: document.getElementById("hero-dropzone"),
    continueBtn: document.getElementById("continue-reading-btn"),
    continueLabel: document.getElementById("continue-reading-label"),
    categoryStrip: document.getElementById("category-strip"),
    activeShelfTitle: document.getElementById("active-shelf-title"),
    activeShelfCount: document.getElementById("active-shelf-count"),
    sortSelect: document.getElementById("sort-select"),
    viewShelfBtn: document.getElementById("view-shelf-btn"),
    viewListBtn: document.getElementById("view-list-btn"),
    booksContainer: document.getElementById("books-container"),

    // Upload Modal
    uploadModal: document.getElementById("upload-modal"),
    closeUploadModal: document.getElementById("close-upload-modal"),
    cancelUploadBtn: document.getElementById("cancel-upload-btn"),
    uploadForm: document.getElementById("upload-form"),
    modalDropzone: document.getElementById("modal-dropzone"),
    pdfFileInput: document.getElementById("pdf-file-input"),
    previewEmpty: document.getElementById("preview-empty-state"),
    previewReady: document.getElementById("preview-ready-state"),
    uploadCoverCanvas: document.getElementById("upload-cover-canvas"),
    previewFileInfo: document.getElementById("preview-file-info"),
    changeFileBtn: document.getElementById("change-file-btn"),
    uploadTitle: document.getElementById("upload-title"),
    uploadAuthor: document.getElementById("upload-author"),
    uploadCategory: document.getElementById("upload-category"),
    uploadSubtitle: document.getElementById("upload-subtitle"),
    uploadDescription: document.getElementById("upload-description"),
    uploadOpenImmediately: document.getElementById("upload-open-immediately"),
    uploadError: document.getElementById("upload-error"),
    submitUploadBtn: document.getElementById("submit-upload-btn"),

    // Edit Modal
    editModal: document.getElementById("edit-modal"),
    closeEditModal: document.getElementById("close-edit-modal"),
    cancelEditBtn: document.getElementById("cancel-edit-btn"),
    editForm: document.getElementById("edit-form"),
    editBookId: document.getElementById("edit-book-id"),
    editFileMeta: document.getElementById("edit-modal-filemeta"),
    editTitle: document.getElementById("edit-title"),
    editAuthor: document.getElementById("edit-author"),
    editCategory: document.getElementById("edit-category"),
    editSubtitle: document.getElementById("edit-subtitle"),
    editDescription: document.getElementById("edit-description"),
    deleteBookBtn: document.getElementById("delete-book-btn"),

    // Install Guide Modal
    installModal: document.getElementById("install-modal"),
    closeInstallModal: document.getElementById("close-install-modal"),
    installModalOk: document.getElementById("install-modal-ok"),

    // Global Drop & Toast
    globalDropOverlay: document.getElementById("global-drop-overlay"),
    toastContainer: document.getElementById("toast-container"),
  };

  /* ---------- Utilities ---------- */
  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function showToast(message, type = "info") {
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(8px)";
      toast.style.transition = "opacity 0.25s ease, transform 0.25s ease";
      setTimeout(() => toast.remove(), 260);
    }, 3400);
  }
  window.FolioToast = showToast;

  function guessCategoryFromName(filename) {
    const lower = filename.toLowerCase();
    if (/(statik|beton|bau|brueck|brück|hydraulik|tragwerk|geotechnik|eurocode|ingenieur|architekt|holzbau)/.test(lower)) {
      return "Bauingenieurwesen";
    }
    if (/(magazin|zeitschrift|journal|ausgabe|heft|report|spiegel|zeit)/.test(lower)) {
      return "Zeitschriften";
    }
    if (/(lern|skript|lehrbuch|studium|vorlesung|mathe|physik|klausur|übung|uebung|workbook|methode)/.test(lower)) {
      return "Lehrbücher";
    }
    return "Fachliteratur";
  }

  function pickAccentColor(category) {
    const map = {
      Bauingenieurwesen: "#1b4965",
      Lehrbücher: "#5b4b8a",
      Zeitschriften: "#2d6a4f",
      Fachliteratur: "#3d5a80",
      Sonstiges: "#6c584c",
    };
    return map[category] || "#1a5f8c";
  }

  /* ---------- PWA Service Worker, Offline Status & Install Prompt ---------- */
  function updateConnectionStatus() {
    const online = navigator.onLine;
    el.pwaStatusDot.classList.toggle("offline", !online);
    el.pwaStatusText.textContent = online ? "Online · Offline bereit" : "Offline-Modus aktiv";
  }

  function initPWA() {
    updateConnectionStatus();
    window.addEventListener("online", () => {
      updateConnectionStatus();
      showToast("Wieder online.", "success");
      if (state.swRegistration) {
        state.swRegistration.update().catch(() => {});
      }
    });
    window.addEventListener("offline", () => {
      updateConnectionStatus();
      showToast("Offline-Modus aktiv — gespeicherte Bücher bleiben lesbar.", "info");
    });

    // Register Service Worker & enable automatic update detection on iOS/Android/Desktop
    let refreshingForUpdate = false;
    function applyAppUpdateNow() {
      if (refreshingForUpdate) return;
      refreshingForUpdate = true;
      window.location.reload();
    }

    function promptOrApplyUpdate(worker) {
      if (worker && worker.state === "installed" && navigator.serviceWorker.controller) {
        // Tell waiting worker to activate immediately
        worker.postMessage({ type: "SKIP_WAITING" });
      }
      if (window.FolioReader?.isOpen()) {
        el.updateBanner?.classList.remove("hidden");
      } else {
        el.updateBanner?.classList.remove("hidden");
      }
    }

    if ("serviceWorker" in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);

      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController) return; // First-time install, no reload needed
        if (window.FolioReader?.isOpen()) {
          el.updateBanner?.classList.remove("hidden");
        } else {
          applyAppUpdateNow();
        }
      });

      navigator.serviceWorker
        .register("./sw.js", { updateViaCache: "none" })
        .then((reg) => {
          state.swRegistration = reg;
          if (reg.waiting) {
            promptOrApplyUpdate(reg.waiting);
          }
          reg.addEventListener("updatefound", () => {
            const installing = reg.installing;
            if (!installing) return;
            installing.addEventListener("statechange", () => {
              if (installing.state === "installed" && navigator.serviceWorker.controller) {
                promptOrApplyUpdate(installing);
              }
            });
          });
          // Proactively check for updates on launch
          reg.update().catch(() => {});
        })
        .catch((err) => {
          console.warn("Service Worker Registrierung übersprungen:", err);
        });

      // Check for updates every time the user switches back to the installed PWA
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && navigator.onLine && state.swRegistration) {
          state.swRegistration.update().catch(() => {});
        }
      });
    }

    el.updateBannerBtn?.addEventListener("click", () => {
      if (state.swRegistration?.waiting) {
        state.swRegistration.waiting.postMessage({ type: "SKIP_WAITING" });
      }
      applyAppUpdateNow();
    });
    el.updateBannerDismiss?.addEventListener("click", () => {
      el.updateBanner?.classList.add("hidden");
    });

    // Manual "Aktualisieren" button (essential for iOS standalone full-screen PWAs!)
    el.pwaRefreshBtn?.addEventListener("click", async () => {
      if (!navigator.onLine) {
        showToast("Du bist gerade offline — deine gespeicherten Bücher sind weiterhin bereit.", "info");
        return;
      }
      el.pwaRefreshBtn.classList.add("spinning");
      showToast("Suche nach neuen Updates & Büchern…", "info");
      try {
        if (state.swRegistration) {
          await state.swRegistration.update();
          if (state.swRegistration.waiting) {
            state.swRegistration.waiting.postMessage({ type: "SKIP_WAITING" });
          }
        }
        // Reload fresh catalog & shell (IndexedDB user uploads & bookmarks stay 100% untouched!)
        window.location.reload();
      } catch {
        el.pwaRefreshBtn.classList.remove("spinning");
        window.location.reload();
      }
    });

    // Capture Android/Desktop native PWA install prompt
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
    });

    // Hide install button if already running installed in standalone mode
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (isStandalone && el.pwaInstallBtn) {
      el.pwaInstallBtn.classList.add("hidden");
    }

    el.pwaInstallBtn?.addEventListener("click", async () => {
      if (state.deferredInstallPrompt) {
        state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        state.deferredInstallPrompt = null;
        if (choice?.outcome === "accepted") {
          el.pwaInstallBtn.classList.add("hidden");
          showToast("Folio wird als App installiert!", "success");
        }
      } else {
        el.installModal.classList.remove("hidden");
      }
    });

    el.closeInstallModal?.addEventListener("click", () => el.installModal.classList.add("hidden"));
    el.installModalOk?.addEventListener("click", () => el.installModal.classList.add("hidden"));
    el.installModal?.addEventListener("click", (e) => {
      if (e.target === el.installModal) el.installModal.classList.add("hidden");
    });
  }

  async function updateStorageFootprint() {
    if (!window.FolioStorage || !el.footerStorageNote) return;
    const localBooks = state.books.filter((b) => b.isLocalUpload);
    const localBytes = localBooks.reduce((sum, b) => sum + (Number(b.fileSize) || 0), 0);
    if (localBooks.length > 0) {
      el.footerStorageNote.textContent = `${localBooks.length} eigene PDF${localBooks.length === 1 ? "" : "s"} (${formatBytes(localBytes)}) privat im Gerätespeicher gesichert.`;
    } else {
      el.footerStorageNote.textContent = "Eigene PDFs werden dauerhaft & privat im Gerätespeicher (IndexedDB) gespeichert.";
    }
  }

  /* ---------- Load Library (Static library.json + IndexedDB User Books) ---------- */
  async function loadBooks() {
    let staticBooks = [];
    try {
      const resp = await fetch("./books/library.json", { cache: "no-cache" });
      if (resp.ok) {
        const raw = await resp.json();
        if (Array.isArray(raw)) {
          staticBooks = raw.map((b) => ({
            ...b,
            isLocalUpload: false,
            fileUrl: `./books/${encodeURIComponent(b.filename)}`,
          }));
        }
      }
    } catch (err) {
      console.warn("Statischer Katalog konnte nicht geladen werden:", err);
    }

    let userBooks = [];
    let overrides = new Map();
    if (window.FolioStorage) {
      try {
        [userBooks, overrides] = await Promise.all([
          window.FolioStorage.listUserBooks(),
          window.FolioStorage.getCatalogOverrides(),
        ]);
      } catch (err) {
        console.error("IndexedDB konnte nicht gelesen werden:", err);
        showToast("Lokaler Gerätespeicher konnte nicht geöffnet werden.", "error");
      }
    }

    const mergedStatic = [];
    for (const book of staticBooks) {
      const ov = overrides.get(book.id);
      if (ov?.deleted) continue;
      mergedStatic.push(ov?.patch ? { ...book, ...ov.patch } : book);
    }

    state.books = [...userBooks, ...mergedStatic];
    renderAll();
    updateStorageFootprint();
  }

  /* ---------- Filtering & Sorting ---------- */
  function getFilteredBooks() {
    const progressMap = window.FolioReader ? window.FolioReader.readAllProgress() : {};
    const q = state.searchQuery.trim().toLowerCase();

    let list = state.books.filter((book) => {
      if (state.activeTab === "recent") {
        const p = progressMap[book.id];
        if (!p || !p.lastReadAt) return false;
      } else if (state.activeTab === "bookmarks") {
        const p = progressMap[book.id];
        if (!p || !Array.isArray(p.bookmarks) || p.bookmarks.length === 0) return false;
      } else if (state.activeTab === "device") {
        if (!book.isLocalUpload) return false;
      }

      if (state.activeCategory !== "ALL" && book.category !== state.activeCategory) {
        return false;
      }

      if (q) {
        const haystack = [
          book.title,
          book.subtitle,
          book.author,
          book.category,
          book.description,
          ...(book.tags || []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });

    list = [...list];
    if (state.activeTab === "recent") {
      list.sort((a, b) => {
        const ta = progressMap[a.id]?.lastReadAt || "";
        const tb = progressMap[b.id]?.lastReadAt || "";
        return tb.localeCompare(ta);
      });
    } else if (state.sortBy === "title") {
      list.sort((a, b) => (a.title || "").localeCompare(b.title || "", "de"));
    } else if (state.sortBy === "author") {
      list.sort((a, b) => (a.author || "").localeCompare(b.author || "", "de"));
    } else if (state.sortBy === "pages") {
      list.sort((a, b) => (b.pages || 0) - (a.pages || 0));
    } else if (state.sortBy === "recent") {
      list.sort((a, b) => (b.addedAt || "").localeCompare(a.addedAt || ""));
    } else {
      list.sort((a, b) => {
        const aLocal = a.isLocalUpload ? 1 : 0;
        const bLocal = b.isLocalUpload ? 1 : 0;
        if (aLocal !== bLocal) return bLocal - aLocal;
        const aFeat = a.featured ? 1 : 0;
        const bFeat = b.featured ? 1 : 0;
        if (aFeat !== bFeat) return bFeat - aFeat;
        return (b.addedAt || "").localeCompare(a.addedAt || "");
      });
    }

    return list;
  }

  /* ---------- Render UI Sections ---------- */
  function renderStatsAndContinue() {
    const totalBooks = state.books.length;
    const totalPages = state.books.reduce((sum, b) => sum + (Number(b.pages) || 0), 0);
    el.topBarStats.textContent = `${totalBooks} ${totalBooks === 1 ? "Buch" : "Bücher"} · ${totalPages} Seiten`;

    const progressMap = window.FolioReader ? window.FolioReader.readAllProgress() : {};
    let latestBook = null;
    let latestTime = "";
    let latestPage = 1;

    for (const book of state.books) {
      const p = progressMap[book.id];
      if (p && p.lastReadAt && p.lastReadAt > latestTime) {
        latestTime = p.lastReadAt;
        latestBook = book;
        latestPage = p.lastPage || 1;
      }
    }

    if (latestBook) {
      el.continueBtn.classList.remove("hidden");
      el.continueLabel.textContent = `Weiterlesen: ${latestBook.title} (S. ${latestPage})`;
      el.continueBtn.onclick = () => openBook(latestBook);
    } else {
      el.continueBtn.classList.add("hidden");
    }
  }

  function renderCategories() {
    const counts = { ALL: state.books.length };
    for (const b of state.books) {
      counts[b.category] = (counts[b.category] || 0) + 1;
    }

    el.categoryStrip.innerHTML = CATEGORIES.map((cat) => {
      const count = counts[cat.id] || 0;
      const isActive = state.activeCategory === cat.id;
      return `
        <button
          type="button"
          class="category-card${isActive ? " active" : ""}"
          role="tab"
          aria-selected="${isActive}"
          data-category="${escapeHtml(cat.id)}"
        >
          <span class="cat-fan" aria-hidden="true">
            <span style="background:${cat.colors[0]}"></span>
            <span style="background:${cat.colors[1]}"></span>
            <span style="background:${cat.colors[2]}"></span>
          </span>
          <span class="cat-name">${escapeHtml(cat.label)}</span>
          <span class="cat-count">${count} Titel</span>
        </button>
      `;
    }).join("");
  }

  function renderBooks() {
    const filtered = getFilteredBooks();
    const progressMap = window.FolioReader ? window.FolioReader.readAllProgress() : {};

    let titleText = state.activeCategory === "ALL" ? "Alle Bücher" : state.activeCategory;
    if (state.activeTab === "recent") titleText = "Zuletzt gelesen";
    if (state.activeTab === "bookmarks") titleText = "Bücher mit Lesezeichen";
    if (state.activeTab === "device") titleText = "Eigene PDFs auf diesem Gerät";
    if (state.searchQuery.trim()) titleText += ` — Suche „${state.searchQuery.trim()}“`;

    el.activeShelfTitle.textContent = titleText;
    el.activeShelfCount.textContent = `${filtered.length} Titel`;

    el.viewShelfBtn.classList.toggle("active", state.viewMode === "shelf");
    el.viewListBtn.classList.toggle("active", state.viewMode === "list");

    if (filtered.length === 0) {
      el.booksContainer.innerHTML = `
        <div class="empty-state">
          <svg width="46" height="46" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
          </svg>
          <h3>Keine Bücher in dieser Ansicht</h3>
          <p>Füge eine neue PDF-Datei von deinem Tablet hinzu oder wähle eine andere Kategorie.</p>
          <button type="button" class="btn btn-primary" id="empty-upload-btn">+ PDF jetzt hinzufügen</button>
        </div>
      `;
      const btn = document.getElementById("empty-upload-btn");
      if (btn) btn.addEventListener("click", () => openUploadModal());
      return;
    }

    if (state.viewMode === "list") {
      el.booksContainer.innerHTML = `<div class="books-list">${filtered
        .map((book) => buildListCardHtml(book, progressMap[book.id]))
        .join("")}</div>`;
    } else {
      el.booksContainer.innerHTML = `<div class="books-shelf-grid">${filtered
        .map((book) => buildShelfCardHtml(book, progressMap[book.id]))
        .join("")}</div>`;
    }

    filtered.forEach((book) => hydrateBookCover(book));
  }

  function buildCoverMarkup(book, prog) {
    const total = prog?.totalPages || book.pages || 1;
    const lastPage = prog?.lastPage || 0;
    const pct = lastPage > 1 ? Math.min(100, Math.round((lastPage / total) * 100)) : 0;
    const hasBookmarks = Array.isArray(prog?.bookmarks) && prog.bookmarks.length > 0;

    return `
      <div class="book-cover-frame" data-open-book="${escapeHtml(book.id)}" style="--book-accent:${escapeHtml(book.accentColor || "#1b4965")}" title="„${escapeHtml(book.title)}“ aufschlagen">
        <div class="book-cover-fallback">
          <span class="fallback-cat">${escapeHtml(book.category)}</span>
          <span class="fallback-title">${escapeHtml(book.title)}</span>
          <span class="fallback-author">${escapeHtml(book.author)}</span>
        </div>
        <canvas class="book-cover-canvas" data-cover-for="${escapeHtml(book.id)}"></canvas>
        ${book.isLocalUpload ? `<span class="cover-device-badge" title="Privat auf diesem Gerät gespeichert">Gerät</span>` : ""}
        ${hasBookmarks ? `<span class="cover-bookmark-ribbon" title="${prog.bookmarks.length} Lesezeichen"></span>` : ""}
        ${pct > 0 ? `<div class="cover-progress-track"><div class="cover-progress-fill" style="width:${pct}%"></div></div>` : ""}
      </div>
    `;
  }

  function buildShelfCardHtml(book, prog) {
    const pages = prog?.totalPages || book.pages || 1;
    const readLabel = prog?.lastPage > 1 ? `Weiterlesen (S. ${prog.lastPage})` : "Buch aufschlagen";
    return `
      <article class="book-shelf-card" data-book-id="${escapeHtml(book.id)}">
        <div class="book-cover-stage">
          ${buildCoverMarkup(book, prog)}
          <button class="book-menu-btn" type="button" data-edit-book="${escapeHtml(book.id)}" title="Details bearbeiten oder entfernen" aria-label="Optionen für ${escapeHtml(book.title)}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <circle cx="12" cy="5" r="1.5" />
              <circle cx="12" cy="12" r="1.5" />
              <circle cx="12" cy="19" r="1.5" />
            </svg>
          </button>
        </div>
        <div class="book-shelf-meta">
          <h3 class="book-shelf-title">${escapeHtml(book.title)}</h3>
          <div class="book-shelf-author">${escapeHtml(book.author)}</div>
          <div class="book-shelf-pills">
            <span class="mini-tag">${escapeHtml(book.category)}</span>
            <span>${pages} S.</span>
          </div>
          <button type="button" class="btn btn-primary book-read-btn" data-open-book="${escapeHtml(book.id)}">
            ${escapeHtml(readLabel)}
          </button>
        </div>
      </article>
    `;
  }

  function buildListCardHtml(book, prog) {
    const pages = prog?.totalPages || book.pages || 1;
    const readLabel = prog?.lastPage > 1 ? `Weiterlesen (S. ${prog.lastPage})` : "Lesen";
    const sizeStr = formatBytes(book.fileSize);
    const tags = (book.tags || [book.category]).slice(0, 4);

    return `
      <article class="book-list-card" data-book-id="${escapeHtml(book.id)}">
        ${buildCoverMarkup(book, prog)}
        <div class="book-list-body">
          <h3 class="book-list-title" data-open-book="${escapeHtml(book.id)}">${escapeHtml(book.title)}</h3>
          <div class="book-list-author">
            ${escapeHtml(book.author)} ${book.subtitle ? `· ${escapeHtml(book.subtitle)}` : ""}
          </div>
          <p class="book-list-desc">${escapeHtml(book.description || "PDF-Dokument bereit für die interaktive Buchansicht.")}</p>
          <div class="book-list-tags">
            ${book.isLocalUpload ? `<span class="mini-tag mini-tag-device">Auf diesem Gerät</span>` : ""}
            <span class="mini-tag">${escapeHtml(book.category)}</span>
            <span class="mini-tag">${pages} Seiten</span>
            ${book.year ? `<span class="mini-tag">${escapeHtml(book.year)}</span>` : ""}
            ${sizeStr ? `<span class="mini-tag">${escapeHtml(sizeStr)}</span>` : ""}
            ${tags
              .filter((t) => t !== book.category && t !== "Gerätespeicher")
              .map((t) => `<span class="mini-tag">${escapeHtml(t)}</span>`)
              .join("")}
          </div>
        </div>
        <div class="book-list-actions">
          <button type="button" class="btn btn-primary" data-open-book="${escapeHtml(book.id)}">${escapeHtml(readLabel)}</button>
          <button type="button" class="btn btn-secondary" data-edit-book="${escapeHtml(book.id)}">Details</button>
        </div>
      </article>
    `;
  }

  function renderAll() {
    renderStatsAndContinue();
    renderCategories();
    renderBooks();
  }

  /* ---------- Lazy Real PDF Cover Rendering ---------- */
  function paintCachedCover(bookId, dataUrl) {
    const canvases = document.querySelectorAll(`canvas[data-cover-for="${CSS.escape(bookId)}"]`);
    if (canvases.length === 0) return;
    const img = new Image();
    img.onload = () => {
      canvases.forEach((canvas) => {
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
      });
    };
    img.src = dataUrl;
  }

  async function hydrateBookCover(book) {
    if (state.coverCache.has(book.id)) {
      paintCachedCover(book.id, state.coverCache.get(book.id));
      return;
    }
    if (state.coverRendering.has(book.id) || !window.pdfjsLib || !book.fileUrl) return;
    state.coverRendering.add(book.id);

    try {
      const loadingTask = window.pdfjsLib.getDocument(book.fileUrl);
      const pdf = await loadingTask.promise;
      const page1 = await pdf.getPage(1);
      const vp1 = page1.getViewport({ scale: 1 });
      const targetWidth = 340;
      const viewport = page1.getViewport({ scale: targetWidth / vp1.width });

      const offscreen = document.createElement("canvas");
      offscreen.width = Math.floor(viewport.width);
      offscreen.height = Math.floor(viewport.height);
      const ctx = offscreen.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, offscreen.width, offscreen.height);

      await page1.render({ canvasContext: ctx, viewport }).promise;
      const dataUrl = offscreen.toDataURL("image/jpeg", 0.88);
      state.coverCache.set(book.id, dataUrl);
      paintCachedCover(book.id, dataUrl);

      if (pdf.numPages && book.pages !== pdf.numPages) {
        book.pages = pdf.numPages;
      }
      pdf.destroy();
    } catch (err) {
      console.warn("Cover konnte nicht gerendert werden:", book.filename, err);
    } finally {
      state.coverRendering.delete(book.id);
    }
  }

  /* ---------- Open Reader ---------- */
  function openBook(book) {
    if (!book || !window.FolioReader) return;
    window.FolioReader.open(book);
  }

  /* ---------- Upload Flow (Direct to IndexedDB — Zero Server Required!) ---------- */
  function openUploadModal(prefilledFile = null) {
    resetUploadModal();
    el.uploadModal.classList.remove("hidden");
    if (prefilledFile) {
      handleSelectedPdfFile(prefilledFile);
    }
  }

  function closeUploadModal() {
    el.uploadModal.classList.add("hidden");
    resetUploadModal();
  }

  function resetUploadModal() {
    state.pendingFile = null;
    state.pendingPages = 1;
    el.uploadForm.reset();
    el.uploadOpenImmediately.checked = true;
    el.previewEmpty.classList.remove("hidden");
    el.previewReady.classList.add("hidden");
    el.uploadError.classList.add("hidden");
    el.submitUploadBtn.disabled = true;
    el.submitUploadBtn.querySelector("span").textContent = "Auf Gerät speichern";
  }

  async function handleSelectedPdfFile(file) {
    el.uploadError.classList.add("hidden");
    if (!file) return;
    const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
    if (!isPdf) {
      el.uploadError.textContent = "Bitte wähle eine gültige PDF-Datei (.pdf) aus.";
      el.uploadError.classList.remove("hidden");
      return;
    }

    state.pendingFile = file;
    const cleanTitle = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
    if (!el.uploadTitle.value.trim()) {
      el.uploadTitle.value = cleanTitle || "Neues PDF-Buch";
    }
    el.uploadCategory.value = guessCategoryFromName(file.name);

    el.previewEmpty.classList.add("hidden");
    el.previewReady.classList.remove("hidden");
    el.previewFileInfo.textContent = `Vorschau wird erstellt… · ${formatBytes(file.size)}`;
    el.submitUploadBtn.disabled = false;

    try {
      const arrayBuf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: arrayBuf }).promise;
      state.pendingPages = pdf.numPages;

      const page1 = await pdf.getPage(1);
      const vp1 = page1.getViewport({ scale: 1 });
      const scale = 320 / vp1.width;
      const viewport = page1.getViewport({ scale });

      const canvas = el.uploadCoverCanvas;
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page1.render({ canvasContext: ctx, viewport }).promise;
      el.previewFileInfo.textContent = `${pdf.numPages} ${pdf.numPages === 1 ? "Seite" : "Seiten"} · ${formatBytes(file.size)}`;
      pdf.destroy();
    } catch (err) {
      console.error("PDF Vorschau Fehler:", err);
      el.uploadError.textContent = "Die Datei scheint keine gültige PDF zu sein oder ist passwortgeschützt.";
      el.uploadError.classList.remove("hidden");
      el.submitUploadBtn.disabled = true;
    }
  }

  async function submitUpload(e) {
    e.preventDefault();
    if (!state.pendingFile || !window.FolioStorage) return;

    const title = el.uploadTitle.value.trim();
    if (!title) {
      el.uploadError.textContent = "Bitte gib einen Buchtitel ein.";
      el.uploadError.classList.remove("hidden");
      return;
    }

    const category = el.uploadCategory.value;
    const meta = {
      originalFilename: state.pendingFile.name,
      title,
      author: el.uploadAuthor.value.trim() || "Eigener Upload",
      category,
      subtitle: el.uploadSubtitle.value.trim(),
      description: el.uploadDescription.value.trim() || "Privat auf diesem Gerät gespeichertes PDF-Buch.",
      pages: state.pendingPages,
      accentColor: pickAccentColor(category),
      tags: [category, "Gerätespeicher"],
    };

    const openNow = el.uploadOpenImmediately.checked;
    el.submitUploadBtn.disabled = true;
    el.submitUploadBtn.querySelector("span").textContent = "Wird gespeichert…";
    el.uploadError.classList.add("hidden");

    try {
      const newBook = await window.FolioStorage.saveUserBook(meta, state.pendingFile);
      try {
        state.coverCache.set(newBook.id, el.uploadCoverCanvas.toDataURL("image/jpeg", 0.88));
      } catch {
        // Ignore
      }

      state.books.unshift(newBook);
      state.activeCategory = "ALL";
      state.activeTab = "all";
      el.navPills.forEach((p) => p.classList.toggle("active", p.dataset.tab === "all"));

      closeUploadModal();
      renderAll();
      updateStorageFootprint();
      showToast(`„${newBook.title}“ wurde privat auf diesem Gerät gespeichert!`, "success");

      if (openNow) {
        openBook(newBook);
      }
    } catch (err) {
      console.error("IndexedDB Speicherfehler:", err);
      el.uploadError.textContent = "Speichern fehlgeschlagen (evtl. nicht genug freier Gerätespeicher).";
      el.uploadError.classList.remove("hidden");
      el.submitUploadBtn.disabled = false;
      el.submitUploadBtn.querySelector("span").textContent = "Auf Gerät speichern";
    }
  }

  /* ---------- Edit / Delete Modal (IndexedDB + Static Catalog Overrides) ---------- */
  function openEditModal(bookId) {
    const book = state.books.find((b) => b.id === bookId);
    if (!book) return;
    el.editBookId.value = book.id;
    const originLabel = book.isLocalUpload ? "Gerätespeicher (privat)" : "Vorinstalliertes Buch";
    el.editFileMeta.textContent = `${originLabel} · ${book.pages || "?"} Seiten · ${formatBytes(book.fileSize)}`;
    el.editTitle.value = book.title || "";
    el.editAuthor.value = book.author || "";
    el.editCategory.value = book.category || "Sonstiges";
    el.editSubtitle.value = book.subtitle || "";
    el.editDescription.value = book.description || "";
    el.deleteBookBtn.textContent = book.isLocalUpload ? "Vom Gerät löschen" : "Aus Regal ausblenden";
    el.editModal.classList.remove("hidden");
  }

  function closeEditModal() {
    el.editModal.classList.add("hidden");
  }

  async function submitEdit(e) {
    e.preventDefault();
    const id = el.editBookId.value;
    const book = state.books.find((b) => b.id === id);
    if (!book || !window.FolioStorage) return;

    const patch = {
      title: el.editTitle.value.trim(),
      author: el.editAuthor.value.trim() || "Unbekannt",
      category: el.editCategory.value,
      subtitle: el.editSubtitle.value.trim(),
      description: el.editDescription.value.trim(),
    };

    try {
      if (book.isLocalUpload) {
        const updated = await window.FolioStorage.updateUserBook(id, patch);
        if (updated) {
          const idx = state.books.findIndex((b) => b.id === id);
          if (idx !== -1) state.books[idx] = updated;
        }
      } else {
        await window.FolioStorage.saveCatalogOverride(id, { patch });
        const idx = state.books.findIndex((b) => b.id === id);
        if (idx !== -1) state.books[idx] = { ...state.books[idx], ...patch };
      }
      closeEditModal();
      renderAll();
      showToast("Buch-Details gespeichert.", "success");
    } catch {
      showToast("Änderungen konnten nicht gespeichert werden.", "error");
    }
  }

  async function deleteCurrentEditBook() {
    const id = el.editBookId.value;
    const book = state.books.find((b) => b.id === id);
    if (!book || !window.FolioStorage) return;

    const confirmText = book.isLocalUpload
      ? `Soll „${book.title}“ wirklich dauerhaft aus dem Gerätespeicher gelöscht werden?`
      : `Soll „${book.title}“ aus deinem Regal auf diesem Gerät ausgeblendet werden?`;
    if (!window.confirm(confirmText)) return;

    try {
      if (book.isLocalUpload) {
        await window.FolioStorage.deleteUserBook(id);
      } else {
        await window.FolioStorage.saveCatalogOverride(id, { deleted: true });
      }
      state.books = state.books.filter((b) => b.id !== id);
      state.coverCache.delete(id);
      closeEditModal();
      renderAll();
      updateStorageFootprint();
      showToast(`„${book.title}“ wurde entfernt.`, "success");
    } catch {
      showToast("Buch konnte nicht entfernt werden.", "error");
    }
  }

  /* ---------- Event Listeners ---------- */
  el.brandHome.addEventListener("click", (e) => {
    e.preventDefault();
    state.activeTab = "all";
    state.activeCategory = "ALL";
    state.searchQuery = "";
    el.searchInput.value = "";
    el.navPills.forEach((p) => p.classList.toggle("active", p.dataset.tab === "all"));
    renderAll();
  });

  el.navPills.forEach((pill) => {
    pill.addEventListener("click", () => {
      state.activeTab = pill.dataset.tab;
      el.navPills.forEach((p) => p.classList.toggle("active", p === pill));
      renderBooks();
    });
  });

  el.searchInput.addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderBooks();
  });

  el.categoryStrip.addEventListener("click", (e) => {
    const card = e.target.closest(".category-card");
    if (!card) return;
    state.activeCategory = card.dataset.category;
    renderCategories();
    renderBooks();
  });

  el.sortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderBooks();
  });

  el.viewShelfBtn.addEventListener("click", () => {
    state.viewMode = "shelf";
    localStorage.setItem("folio_pwa_view_mode", "shelf");
    renderBooks();
  });

  el.viewListBtn.addEventListener("click", () => {
    state.viewMode = "list";
    localStorage.setItem("folio_pwa_view_mode", "list");
    renderBooks();
  });

  el.booksContainer.addEventListener("click", (e) => {
    const editBtn = e.target.closest("[data-edit-book]");
    if (editBtn) {
      e.stopPropagation();
      openEditModal(editBtn.dataset.editBook);
      return;
    }
    const openTarget = e.target.closest("[data-open-book]");
    if (openTarget) {
      const book = state.books.find((b) => b.id === openTarget.dataset.openBook);
      if (book) openBook(book);
    }
  });

  el.openUploadBtn.addEventListener("click", () => openUploadModal());
  el.heroUploadBtn.addEventListener("click", () => openUploadModal());
  el.heroDropzone.addEventListener("click", () => openUploadModal());
  el.heroDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openUploadModal();
    }
  });

  ["dragenter", "dragover"].forEach((evtName) => {
    el.heroDropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.heroDropzone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((evtName) => {
    el.heroDropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.heroDropzone.classList.remove("drag-over");
    });
  });
  el.heroDropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) openUploadModal(file);
  });

  el.closeUploadModal.addEventListener("click", closeUploadModal);
  el.cancelUploadBtn.addEventListener("click", closeUploadModal);
  el.uploadModal.addEventListener("click", (e) => {
    if (e.target === el.uploadModal) closeUploadModal();
  });
  el.modalDropzone.addEventListener("click", (e) => {
    if (e.target === el.changeFileBtn) return;
    el.pdfFileInput.click();
  });
  el.changeFileBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    el.pdfFileInput.click();
  });
  el.pdfFileInput.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) handleSelectedPdfFile(file);
  });
  ["dragenter", "dragover"].forEach((evtName) => {
    el.modalDropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.modalDropzone.classList.add("drag-over");
    });
  });
  ["dragleave", "drop"].forEach((evtName) => {
    el.modalDropzone.addEventListener(evtName, (e) => {
      e.preventDefault();
      el.modalDropzone.classList.remove("drag-over");
    });
  });
  el.modalDropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) handleSelectedPdfFile(file);
  });
  el.uploadForm.addEventListener("submit", submitUpload);

  el.closeEditModal.addEventListener("click", closeEditModal);
  el.cancelEditBtn.addEventListener("click", closeEditModal);
  el.editModal.addEventListener("click", (e) => {
    if (e.target === el.editModal) closeEditModal();
  });
  el.editForm.addEventListener("submit", submitEdit);
  el.deleteBookBtn.addEventListener("click", deleteCurrentEditBook);

  // Global drag & drop
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (window.FolioReader?.isOpen()) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    dragDepth++;
    el.globalDropOverlay.classList.remove("hidden");
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      el.globalDropOverlay.classList.add("hidden");
    }
  });
  window.addEventListener("dragover", (e) => {
    if (!window.FolioReader?.isOpen()) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    dragDepth = 0;
    el.globalDropOverlay.classList.add("hidden");
    if (window.FolioReader?.isOpen()) return;
    if (el.uploadModal.contains(e.target) || el.heroDropzone.contains(e.target)) return;
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) openUploadModal(file);
  });

  document.addEventListener("keydown", (e) => {
    if (window.FolioReader?.isOpen()) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      el.searchInput.focus();
      el.searchInput.select();
    } else if (e.key === "Escape") {
      if (!el.uploadModal.classList.contains("hidden")) closeUploadModal();
      if (!el.editModal.classList.contains("hidden")) closeEditModal();
      if (!el.installModal.classList.contains("hidden")) el.installModal.classList.add("hidden");
    }
  });

  if (window.FolioReader) {
    window.FolioReader.onStateChange(() => {
      renderStatsAndContinue();
      renderBooks();
    });
  }

  initPWA();
  loadBooks();
})();
