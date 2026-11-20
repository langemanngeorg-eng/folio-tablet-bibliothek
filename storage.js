/**
 * Folio PWA Storage — Dauerhafter Gerätespeicher (IndexedDB)
 * Speichert eigene hochgeladene PDFs direkt als binäre Blobs auf Tablet / PC,
 * komplett ohne externen Server und auch offline verfügbar.
 */
window.FolioStorage = (() => {
  const DB_NAME = "folio_pwa_library_v1";
  const DB_VERSION = 1;
  const STORE_USER_BOOKS = "user_books";
  const STORE_OVERRIDES = "catalog_overrides";

  let dbPromise = null;
  const activeObjectUrls = new Map(); // bookId -> blobUrl

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB wird von diesem Browser nicht unterstützt."));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_USER_BOOKS)) {
          db.createObjectStore(STORE_USER_BOOKS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_OVERRIDES)) {
          db.createObjectStore(STORE_OVERRIDES, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB konnte nicht geöffnet werden."));
    });
    return dbPromise;
  }

  function runTx(storeName, mode, operation) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          let result;
          try {
            result = operation(store);
          } catch (err) {
            reject(err);
            return;
          }
          if (result && typeof result.onsuccess !== "undefined") {
            result.onsuccess = () => resolve(result.result);
            result.onerror = () => reject(result.error);
          } else {
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error);
          }
        })
    );
  }

  function makeObjectUrl(bookId, blob) {
    if (activeObjectUrls.has(bookId)) {
      return activeObjectUrls.get(bookId);
    }
    const url = URL.createObjectURL(blob);
    activeObjectUrls.set(bookId, url);
    return url;
  }

  function revokeObjectUrl(bookId) {
    const existing = activeObjectUrls.get(bookId);
    if (existing) {
      URL.revokeObjectURL(existing);
      activeObjectUrls.delete(bookId);
    }
  }

  async function requestPersistence() {
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      try {
        return await navigator.storage.persist();
      } catch {
        return false;
      }
    }
    return false;
  }

  async function getStorageEstimate() {
    if (navigator.storage && typeof navigator.storage.estimate === "function") {
      try {
        const est = await navigator.storage.estimate();
        return {
          usage: est.usage || 0,
          quota: est.quota || 0,
        };
      } catch {
        return null;
      }
    }
    return null;
  }

  async function listUserBooks() {
    const records = await runTx(STORE_USER_BOOKS, "readonly", (store) => store.getAll());
    if (!Array.isArray(records)) return [];
    return records
      .sort((a, b) => (b.addedAt || "").localeCompare(a.addedAt || ""))
      .map((rec) => {
        const { pdfBlob, ...meta } = rec;
        return {
          ...meta,
          isLocalUpload: true,
          fileUrl: pdfBlob ? makeObjectUrl(rec.id, pdfBlob) : "",
        };
      });
  }

  async function saveUserBook(meta, fileOrBlob) {
    await requestPersistence();
    const id =
      meta.id ||
      `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const blob =
      fileOrBlob instanceof Blob
        ? new Blob([fileOrBlob], { type: "application/pdf" })
        : new Blob([fileOrBlob], { type: "application/pdf" });

    const record = {
      id,
      title: meta.title || "Neues PDF-Buch",
      subtitle: meta.subtitle || "",
      author: meta.author || "Eigener Upload",
      category: meta.category || "Sonstiges",
      year: meta.year || new Date().getFullYear(),
      pages: Number(meta.pages) || 1,
      language: meta.language || "Deutsch",
      description: meta.description || "Auf diesem Gerät gespeichertes PDF-Buch.",
      filename: meta.originalFilename || meta.filename || `${id}.pdf`,
      accentColor: meta.accentColor || "#1a5f8c",
      tags: Array.isArray(meta.tags) && meta.tags.length ? meta.tags : [meta.category || "PDF", "Gerätespeicher"],
      featured: false,
      isSample: false,
      isLocalUpload: true,
      fileSize: blob.size,
      addedAt: new Date().toISOString(),
      pdfBlob: blob,
    };

    await runTx(STORE_USER_BOOKS, "readwrite", (store) => store.put(record));
    const { pdfBlob, ...clean } = record;
    return {
      ...clean,
      fileUrl: makeObjectUrl(id, pdfBlob),
    };
  }

  async function updateUserBook(bookId, patch) {
    const existing = await runTx(STORE_USER_BOOKS, "readonly", (store) => store.get(bookId));
    if (!existing) return null;
    const updated = {
      ...existing,
      title: patch.title !== undefined ? patch.title : existing.title,
      subtitle: patch.subtitle !== undefined ? patch.subtitle : existing.subtitle,
      author: patch.author !== undefined ? patch.author : existing.author,
      category: patch.category !== undefined ? patch.category : existing.category,
      description: patch.description !== undefined ? patch.description : existing.description,
    };
    await runTx(STORE_USER_BOOKS, "readwrite", (store) => store.put(updated));
    const { pdfBlob, ...clean } = updated;
    return {
      ...clean,
      fileUrl: pdfBlob ? makeObjectUrl(bookId, pdfBlob) : "",
    };
  }

  async function deleteUserBook(bookId) {
    revokeObjectUrl(bookId);
    await runTx(STORE_USER_BOOKS, "readwrite", (store) => store.delete(bookId));
  }

  async function getCatalogOverrides() {
    const rows = await runTx(STORE_OVERRIDES, "readonly", (store) => store.getAll());
    const map = new Map();
    if (Array.isArray(rows)) {
      for (const r of rows) {
        map.set(r.id, r);
      }
    }
    return map;
  }

  async function saveCatalogOverride(bookId, overrideData) {
    const existing =
      (await runTx(STORE_OVERRIDES, "readonly", (store) => store.get(bookId))) || { id: bookId };
    const merged = {
      ...existing,
      ...overrideData,
      patch: { ...(existing.patch || {}), ...(overrideData.patch || {}) },
    };
    await runTx(STORE_OVERRIDES, "readwrite", (store) => store.put(merged));
    return merged;
  }

  return {
    listUserBooks,
    saveUserBook,
    updateUserBook,
    deleteUserBook,
    getCatalogOverrides,
    saveCatalogOverride,
    getStorageEstimate,
    requestPersistence,
  };
})();
