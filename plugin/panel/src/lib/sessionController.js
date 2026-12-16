import { deriveTitle } from './sessionList.js';

const VERSION = 1;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyIndex() {
  return { version: VERSION, activeId: null, sessions: [] };
}

function isoTime(now) {
  const value = typeof now === 'function' ? now() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function validIndex(value) {
  if (!value || value.version !== VERSION || !Array.isArray(value.sessions)) return emptyIndex();
  return {
    version: VERSION,
    activeId: typeof value.activeId === 'string' ? value.activeId : null,
    sessions: value.sessions.map((meta) => {
      const copy = clone(meta);
      delete copy.touched;
      return copy;
    }),
  };
}

function backendRef(value) {
  if (!value || typeof value !== 'object' || !value.kind || !value.id) return null;
  return { kind: String(value.kind), id: String(value.id) };
}

export function sanitizeRestored(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const next = clone(entry);
    if (next.type === 'tool-call' && next.state === 'awaiting-approval') next.state = 'denied';
    if (next.type === 'question' && next.state === 'pending') next.state = 'cancelled';
    if (next.state === 'streaming') next.state = 'complete';
    if (Object.prototype.hasOwnProperty.call(next, 'streaming')) next.streaming = false;
    if (Object.prototype.hasOwnProperty.call(next, 'isStreaming')) next.isStreaming = false;
    return next;
  });
}

export function createSessionController({
  store,
  now = () => Date.now(),
  uuid,
  deps = {},
  setTimeoutImpl,
  clearTimeoutImpl,
} = {}) {
  if (!store || typeof store.loadIndex !== 'function') {
    throw new TypeError('A session store is required');
  }
  if (typeof uuid !== 'function') throw new TypeError('A UUID function is required');
  const scheduleTimeout = setTimeoutImpl || deps.setTimeout || setTimeout;
  const cancelTimeout = clearTimeoutImpl || deps.clearTimeout || clearTimeout;
  const listeners = new Set();
  let index = emptyIndex();
  let persistedIndex = emptyIndex();
  let indexRetryCount = 0;
  let activeId = null;
  let activeMeta = null;
  let latestEntries = [];
  let transcriptDirty = false;
  let refDirty = false;
  let loadedRevision = null;
  let timer = null;
  let booted = false;
  let operationTail = Promise.resolve();

  function report(message, error) {
    if (typeof deps.log !== 'function') return;
    try { deps.log(`${message}: ${error?.message || String(error || '')}`); } catch {}
  }

  function snapshot() {
    return { sessions: clone(index.sessions), activeId };
  }

  function publish() {
    const value = snapshot();
    for (const listener of [...listeners]) {
      try { listener(value); } catch {}
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function enqueue(operation) {
    const pending = operationTail.then(operation, operation);
    operationTail = pending.catch(() => {});
    return pending;
  }

  function currentIndexMeta() {
    return index.sessions.find((meta) => meta.id === activeId) || null;
  }

  function upsertActiveMeta() {
    if (!activeMeta) return;
    const position = index.sessions.findIndex((meta) => meta.id === activeMeta.id);
    const value = clone(activeMeta);
    delete value.touched;
    if (position >= 0) index.sessions[position] = value;
    else index.sessions.push(value);
  }

  function saveIndex() {
    const writing = transcriptDirty && Boolean(activeMeta);
    let conflictId = null;
    let savedActive = false;
    try {
      const next = {
        ...index,
        sessions: index.sessions.map((meta) => {
          const value = clone(meta);
          delete value.touched;
          return value;
        }),
      };
      if (typeof store.mutateIndex === 'function') {
        const previous = new Map(persistedIndex.sessions.map((meta) => [meta.id, meta]));
        index = validIndex(store.mutateIndex((latest) => {
          const merged = new Map(latest.sessions.map((meta) => [meta.id, meta]));
          for (const value of next.sessions) {
            const { id } = value;
            const before = previous.get(id);
            const current = merged.get(id);
            if (id === activeId && (writing || refDirty)) {
              // A draft has no row. A legacy row starts at revision zero.
              const revision = current ? current.transcriptRevision || 0 : null;
              if (revision !== loadedRevision) {
                if (!writing) continue;
                conflictId = `chat-${uuid()}`;
                if (conflictId === id || merged.has(conflictId)) throw new Error('Session copy ID collision');
                merged.set(conflictId, {
                  ...value, id: conflictId, transcriptRevision: 1, createdAt: isoTime(now), archived: false,
                  title: (deps.conflictTitle || 'Conflict copy') + ' · ' + (value.title || id), titleSource: 'manual',
                });
                continue;
              }
              value.transcriptRevision = (revision || 0) + 1;
              savedActive = true;
            } else if (!current && (before || (id === activeId && loadedRevision !== null))) continue;
            const patch = {};
            for (const key of Object.keys(value)) {
              if (!before || JSON.stringify(before[key]) !== JSON.stringify(value[key])) patch[key] = value[key];
            }
            if (Object.keys(patch).length) merged.set(id, { ...merged.get(id), ...patch });
          }
          let selected = next.activeId !== persistedIndex.activeId ? next.activeId : latest.activeId;
          if (writing) selected = conflictId || activeId;
          return { ...latest, sessions: [...merged.values()], activeId: merged.has(selected) ? selected : null };
        }, { entries: writing ? latestEntries : null }));
        if (conflictId) activeId = conflictId;
        if (activeMeta) {
          const saved = currentIndexMeta();
          if (saved && (savedActive || conflictId || loadedRevision === null
            || (saved.transcriptRevision || 0) === loadedRevision)) {
            activeMeta = { ...clone(saved), touched: activeMeta.touched };
            loadedRevision = saved.transcriptRevision || 0;
          }
        }
      } else {
        if (writing) store.saveTranscript(activeId, latestEntries);
        store.saveIndex(next);
      }
      persistedIndex = clone(index);
      indexRetryCount = 0;
      transcriptDirty = false;
      refDirty = false;
      if (conflictId) {
        report('Session conflict', 'Saved local changes as a separate chat');
        deps.onConflict?.(conflictId);
      }
    } catch (error) {
      report('Session index save failed', error);
      if (error.code === 'SESSION_STORE_BUSY' && indexRetryCount++ < 3) {
        scheduleTimeout(() => { saveIndex(); publish(); }, 100);
      }
    }
  }

  function materialized() {
    return Boolean(activeMeta && (
      activeMeta.touched
      || latestEntries.length
      || index.sessions.some((meta) => meta.id === activeMeta.id)
    ));
  }

  function refreshActiveMeta() {
    if (!activeMeta) return;
    activeMeta.entryCount = latestEntries.length;
    if (activeMeta.titleSource !== 'manual') {
      activeMeta.title = deriveTitle(latestEntries);
      activeMeta.titleSource = 'auto';
    }
  }

  function refreshActiveModel() {
    if (!activeMeta || typeof deps.currentModel !== 'function') return;
    activeMeta.model = deps.currentModel() || null;
  }

  function persistActive() {
    if (!activeMeta || !activeId || (!transcriptDirty && !refDirty)) return false;
    if (!activeMeta.workDir && deps.currentWorkDir) activeMeta.workDir = deps.currentWorkDir() || null;
    const currentRef = backendRef(
      typeof deps.getBackendRef === 'function' ? deps.getBackendRef() : null,
    );
    if (currentRef) activeMeta.backendRef = currentRef;
    refreshActiveModel();
    refreshActiveMeta();
    upsertActiveMeta();
    index.activeId = activeId;
    saveIndex();
    publish();
    return !transcriptDirty && !refDirty;
  }

  function clearDebounce() {
    if (timer === null) return;
    cancelTimeout(timer);
    timer = null;
  }

  function flush() {
    clearDebounce();
    return persistActive();
  }

  function schedulePersist(immediate) {
    clearDebounce();
    if (immediate) {
      persistActive();
      return;
    }
    timer = scheduleTimeout(() => {
      timer = null;
      persistActive();
    }, 400);
  }

  async function newMeta() {
    const timestamp = isoTime(now);
    return {
      id: `chat-${uuid()}`,
      title: null,
      titleSource: 'auto',
      createdAt: timestamp,
      updatedAt: timestamp,
      backend: deps.currentBackend(),
      channel: deps.currentChannel(),
      model: deps.currentModel() || null,
      ...(deps.defaultWorkDir ? { workDir: await deps.defaultWorkDir() || null } : {}),
      backendRef: null,
      archived: false,
      entryCount: 0,
      touched: false,
    };
  }

  async function switchAway() {
    clearDebounce();
    await Promise.resolve(deps.stopActiveTurn && deps.stopActiveTurn());
    persistActive();
    if (transcriptDirty || refDirty) throw new Error('Save the current chat before switching');
    await Promise.resolve(deps.resetActiveBackend && deps.resetActiveBackend());
    await Promise.resolve(deps.cancelPendingUi && deps.cancelPendingUi());
    persistActive();
    if (transcriptDirty || refDirty) throw new Error('Save the current chat before switching');
  }

  async function createSessionInternal() {
    const draft = await newMeta();
    if (activeMeta) await switchAway();
    await bindSession(draft);
    activeMeta = draft;
    activeId = activeMeta.id;
    loadedRevision = null;
    latestEntries = [];
    index.activeId = null;
    saveIndex();
    if (typeof deps.setEntries === 'function') deps.setEntries([]);
    publish();
    return activeId;
  }

  async function bootInternal() {
    if (booted) return snapshot();
    booted = true;
    try { index = validIndex(store.loadIndex()); } catch (error) {
      report('Session index load failed', error);
      index = emptyIndex();
    }
    persistedIndex = clone(index);
    const meta = index.sessions.find((candidate) => candidate.id === index.activeId);
    if (!meta || meta.archived || meta.backend !== deps.currentBackend()) {
      activeId = null;
      activeMeta = null;
      return createSessionInternal();
    }
    activeId = meta.id;
    activeMeta = { ...clone(meta), touched: true };
    loadedRevision = meta.transcriptRevision || 0;
    let transcript = null;
    try { transcript = store.loadTranscript(activeId); } catch (error) {
      report('Session transcript load failed', error);
    }
    latestEntries = sanitizeRestored(transcript && transcript.entries);
    refreshActiveMeta();
    if (typeof deps.setEntries === 'function') deps.setEntries(clone(latestEntries));
    if (typeof deps.adoptBackendRef === 'function') {
      await Promise.resolve(deps.adoptBackendRef(activeMeta.backend, backendRef(activeMeta.backendRef)));
    }
    if (typeof deps.rotateHostConversation === 'function') {
      await Promise.resolve(deps.rotateHostConversation(activeId, { workDir: activeMeta.workDir }));
    }
    publish();
    return snapshot();
  }

  async function bindSession(target, restore = false) {
    let rotated = false;
    try {
      if (target.backend !== deps.currentBackend()) await deps.selectBackend?.(target.backend);
      const transcript = restore ? store.loadTranscript(target.id) : null;
      if (restore && !transcript && target.entryCount > 0) throw new Error('Session transcript unavailable');
      const entries = sanitizeRestored(transcript?.entries);
      await deps.rotateHostConversation?.(target.id, { workDir: target.workDir });
      rotated = true;
      await deps.adoptBackendRef?.(target.backend, backendRef(target.backendRef));
      return entries;
    } catch (error) {
      if (activeMeta) {
        if (activeMeta.backend !== deps.currentBackend()) await deps.selectBackend?.(activeMeta.backend);
        await deps.adoptBackendRef?.(activeMeta.backend, backendRef(activeMeta.backendRef));
        if (rotated) await deps.rotateHostConversation?.(activeId, { workDir: activeMeta.workDir });
      }
      throw error;
    }
  }

  async function switchToInternal(id) {
    const target = (store.mutateIndex ? store.loadIndex() : index).sessions.find((meta) => meta.id === id);
    if (!target) throw new Error(`Unknown session: ${id}`);
    if (id === activeId) return snapshot();
    if (activeMeta) await switchAway();
    const entries = await bindSession(target, true);
    activeId = target.id;
    activeMeta = { ...clone(target), touched: true };
    loadedRevision = target.transcriptRevision || 0;
    latestEntries = entries;
    deps.setEntries?.(clone(latestEntries));
    refreshActiveMeta();
    index.activeId = activeId;
    saveIndex();
    publish();
    return snapshot();
  }

  function recordEntries(entries, event) {
    if (!activeMeta) return;
    latestEntries = clone(Array.isArray(entries) ? entries : []);
    if (!materialized()) return;
    activeMeta.updatedAt = isoTime(now);
    refreshActiveModel();
    refreshActiveMeta();
    upsertActiveMeta();
    transcriptDirty = true;
    publish();
    schedulePersist(event?.type === 'turn-end' || event?.type === 'error');
  }

  function recordBackendRef(ref) {
    if (!activeMeta) return;
    const next = backendRef(ref);
    if (JSON.stringify(next) === JSON.stringify(activeMeta.backendRef) && !transcriptDirty) return;
    activeMeta.backendRef = next;
    activeMeta.updatedAt = isoTime(now);
    activeMeta.touched = true;
    upsertActiveMeta();
    index.activeId = activeId;
    refDirty = true;
    saveIndex();
    publish();
  }

  function rename(id, title) {
    const value = String(title || '').trim();
    const meta = index.sessions.find(candidate => candidate.id === id) || (id === activeId ? activeMeta : null);
    if (!meta) return false;
    const fields = { title: value || null, titleSource: 'manual', updatedAt: isoTime(now) };
    Object.assign(meta, fields);
    if (id === activeId) {
      Object.assign(activeMeta, fields, { touched: true });
      if (meta === activeMeta) upsertActiveMeta();
      index.activeId = id;
    }
    saveIndex();
    publish();
    return true;
  }

  async function archiveInternal(id) {
    if (id === activeId && activeMeta) {
      activeMeta.touched = true;
      await createSessionInternal();
    }
    const meta = index.sessions.find((candidate) => candidate.id === id);
    if (!meta) return false;
    meta.archived = true;
    meta.updatedAt = isoTime(now);
    saveIndex();
    publish();
    return true;
  }

  function unarchive(id) {
    const meta = index.sessions.find((candidate) => candidate.id === id);
    if (!meta) return false;
    meta.archived = false;
    meta.updatedAt = isoTime(now);
    saveIndex();
    publish();
    return true;
  }

  async function removeInternal(id) {
    // Flushing a different chat can refresh the index after the user chose a revision.
    let meta = id === activeId ? activeMeta : index.sessions.find(item => item.id === id);
    if (!meta) return null;
    if (transcriptDirty || refDirty) {
      const originalId = activeId;
      flush();
      if (transcriptDirty || refDirty) throw new Error('Save the current chat before deleting');
      if (originalId !== activeId) throw new Error('Session changed in another panel. Review both copies before deleting.');
      if (id === activeId) meta = activeMeta;
    }
    const ref = backendRef(meta.backendRef);
    if (store.mutateIndex && id === activeId) {
      const current = store.loadIndex().sessions.find(item => item.id === id);
      if (current?.transcriptRevision !== meta.transcriptRevision) throw new Error('Session changed in another panel.');
    }
    if (id === activeId) await createSessionInternal();
    if (store.mutateIndex) {
      index = validIndex(store.mutateIndex(latest => {
        const current = latest.sessions.find(item => item.id === id);
        if (!current || current.transcriptRevision !== meta.transcriptRevision) {
          throw new Error('Session changed in another panel. Reload before deleting.');
        }
        return { ...latest, sessions: latest.sessions.filter(item => item.id !== id),
          activeId: latest.activeId === id ? null : latest.activeId };
      }, { deleteId: id }));
      persistedIndex = clone(index);
      publish();
      return index.sessions.some(item => ref && item.backendRef?.kind === ref.kind
        && item.backendRef.id === ref.id) ? null : ref;
    }
    try { store.deleteTranscript(id); } catch (error) {
      report('Session transcript delete failed', error);
    }
    index.sessions = index.sessions.filter((candidate) => candidate.id !== id);
    if (index.activeId === id) index.activeId = null;
    saveIndex();
    publish();
    return ref;
  }

  return {
    boot: () => enqueue(bootInternal),
    createSession: () => enqueue(createSessionInternal),
    switchTo: (id) => enqueue(() => switchToInternal(id)),
    recordEntries,
    recordBackendRef,
    rename,
    archive: (id) => enqueue(() => archiveInternal(id)),
    unarchive,
    remove: (id) => enqueue(() => removeInternal(id)),
    flush,
    snapshot,
    subscribe,
  };
}
