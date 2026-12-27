/**
 * Lightweight per-book World Info persistence coordinator.
 *
 * Guarantees within a single browser instance:
 * - Independent debounce timers and concurrent I/O across different books.
 * - Strict sequential execution of saves, deletes, and read-modify-write operations
 *   for the same book so older writes cannot overwrite newer ones or resurrect deleted books.
 * - Debounced ordinary edits coalesce with each other, while explicit `immediately: true`
 *   saves are never silently discarded or spoofed by another caller's snapshot.
 * - Immutable JSON snapshots captured at save call time.
 * - External post-save notifications (`WORLDINFO_UPDATED`) are decoupled from the per-book
 *   I/O lock so listeners calling `saveWorldInfo` on the same book never deadlock.
 * - Stale failure isolation and automatic per-book state cleanup once idle.
 *
 * Note: Scope is a single browser instance; concurrent cross-device edits to the same book
 * are outside this coordinator's scope.
 */

/**
 * @typedef {{ kind: 'save', revision: number, data: any, payload: string, resolvers: Array<(ok: boolean) => void> }} SaveOp
 * @typedef {{ kind: 'delete', revision: number, performDelete: (name: string) => Promise<boolean>, resolvers: Array<(ok: boolean) => void> }} DeleteOp
 * @typedef {{ kind: 'custom', revision: number, run: (helpers: { commitSave: (data: any) => Promise<boolean> }) => Promise<any>, resolve: (value: any) => void, reject: (err: unknown) => void }} CustomOp
 * @typedef {SaveOp | DeleteOp | CustomOp} QueueOp
 *
 * @typedef {object} BookState
 * @property {number} revision
 * @property {QueueOp[]} queue
 * @property {{ revision: number, data: any, payload: string } | null} debouncedSave
 * @property {ReturnType<typeof setTimeout> | null} timer
 * @property {boolean} running
 */

/**
 * @param {object} options
 * @param {(name: string, data: any, payload: string) => Promise<boolean>} options.onSave
 * @param {(name: string, data: any, meta: { isLatest: boolean }) => Promise<void> | void} [options.onSaveSuccess]
 * @param {(name: string, data: any, meta: { isLatest: boolean, error: unknown }) => void} [options.onSaveFailure]
 * @param {(name: string, data: any) => void} [options.onCacheSet]
 * @param {(name: string) => void} [options.onCacheDelete]
 * @param {number} [options.debounceMs=1000]
 */
export function createWorldInfoPersistence({
    onSave,
    onSaveSuccess,
    onSaveFailure,
    onCacheSet,
    onCacheDelete,
    debounceMs = 1000,
}) {
    /** @type {Map<string, BookState>} */
    const books = new Map();

    /**
     * @param {string} name
     * @returns {BookState}
     */
    function getOrCreateState(name) {
        let state = books.get(name);
        if (!state) {
            state = {
                revision: 0,
                queue: [],
                debouncedSave: null,
                timer: null,
                running: false,
            };
            books.set(name, state);
        }
        return state;
    }

    /**
     * @param {string} name
     * @param {BookState} state
     */
    function cleanupIfIdle(name, state) {
        if (!state.running && state.timer === null && state.debouncedSave === null && state.queue.length === 0) {
            if (books.get(name) === state) {
                books.delete(name);
            }
        }
    }

    /**
     * @param {BookState} state
     */
    function clearBookTimer(state) {
        if (state.timer !== null) {
            clearTimeout(state.timer);
            state.timer = null;
        }
    }

    /**
     * Fires post-save notifications decoupled from `state.running` so listeners that
     * re-entrantly invoke `saveWorldInfo` on the same book never deadlock the queue.
     * @param {string} name
     * @param {any} data
     * @param {boolean} isLatest
     * @returns {Promise<void>}
     */
    function scheduleSaveSuccessNotification(name, data, isLatest) {
        if (typeof onSaveSuccess !== 'function') {
            return Promise.resolve();
        }
        return Promise.resolve()
            .then(() => onSaveSuccess(name, data, { isLatest }))
            .catch((err) => {
                console.error(`[WI] Post-save hook failed for "${name}":`, err);
            });
    }

    /**
     * Executes a single save I/O step and returns `{ ok, notifyPromise }`.
     * @param {string} name
     * @param {BookState} state
     * @param {{ revision: number, data: any, payload: string }} op
     * @returns {Promise<{ ok: boolean, notifyPromise: Promise<void> }>}
     */
    async function executeSaveIo(name, state, op) {
        let ok = false;
        let error = null;
        try {
            ok = Boolean(await onSave(name, op.data, op.payload));
        } catch (err) {
            ok = false;
            error = err;
        }

        const isLatest = state.revision === op.revision;
        if (ok) {
            const notifyPromise = scheduleSaveSuccessNotification(name, op.data, isLatest);
            return { ok: true, notifyPromise };
        }

        onSaveFailure?.(name, op.data, { isLatest, error });
        return { ok: false, notifyPromise: Promise.resolve() };
    }

    /**
     * Picks the next ready operation from `state.queue` or `state.debouncedSave`.
     * Explicit `save` ops waiting ahead of a `custom` read-modify-write op (before any
     * intervening `delete`) run first so `custom` reads and merges on top of the latest state.
     * @param {BookState} state
     * @returns {QueueOp | null}
     */
    function popNextReadyOp(state) {
        const debounceReady = state.debouncedSave !== null && state.timer === null;
        if (state.queue.length === 0) {
            if (!debounceReady) {
                return null;
            }
            const d = state.debouncedSave;
            state.debouncedSave = null;
            return { kind: 'save', revision: d.revision, data: d.data, payload: d.payload, resolvers: [] };
        }

        const head = state.queue[0];
        if (debounceReady && state.debouncedSave.revision < head.revision) {
            const d = state.debouncedSave;
            state.debouncedSave = null;
            return { kind: 'save', revision: d.revision, data: d.data, payload: d.payload, resolvers: [] };
        }

        if (head.kind === 'custom') {
            // If an explicit save was queued behind a pending custom RMW op (with no delete in between),
            // commit that explicit save first so the RMW op reads the latest persisted state instead of being overwritten.
            for (let i = 1; i < state.queue.length; i++) {
                if (state.queue[i].kind === 'delete') {
                    break;
                }
                if (state.queue[i].kind === 'save') {
                    return state.queue.splice(i, 1)[0];
                }
            }
        }

        return state.queue.shift();
    }

    /**
     * @param {string} name
     * @param {BookState} state
     */
    function startDrain(name, state) {
        if (state.running) {
            return;
        }
        void drain(name, state);
    }

    /**
     * @param {string} name
     * @param {BookState} state
     */
    async function drain(name, state) {
        if (state.running) {
            return;
        }
        state.running = true;

        try {
            while (true) {
                const op = popNextReadyOp(state);
                if (!op) {
                    break;
                }

                if (op.kind === 'delete') {
                    let ok = false;
                    try {
                        ok = Boolean(await op.performDelete(name));
                    } catch {
                        ok = false;
                    }

                    const isLatest = state.revision === op.revision;
                    if (ok && isLatest) {
                        onCacheDelete?.(name);
                    }

                    for (const resolve of op.resolvers) {
                        resolve(ok);
                    }
                    continue;
                }

                if (op.kind === 'custom') {
                    const baseRevision = state.revision;
                    /** @type {Promise<void>[]} */
                    const notifications = [];
                    const commitSave = async (data) => {
                        const payload = JSON.stringify({ name, data });
                        const snapshot = JSON.parse(payload).data;
                        state.revision += 1;
                        const commitRev = state.revision;
                        onCacheSet?.(name, snapshot);

                        // Absorb any older pending debounced edit already incorporated into `data`
                        if (state.debouncedSave && state.debouncedSave.revision <= baseRevision) {
                            clearBookTimer(state);
                            state.debouncedSave = null;
                        }

                        const { ok, notifyPromise } = await executeSaveIo(name, state, {
                            revision: commitRev,
                            data: snapshot,
                            payload,
                        });
                        notifications.push(notifyPromise);
                        return ok;
                    };

                    try {
                        const result = await op.run({ commitSave });
                        const allNotified = notifications.length > 0 ? Promise.all(notifications) : Promise.resolve();
                        void allNotified.then(() => op.resolve(result));
                    } catch (err) {
                        op.reject(err);
                    }
                    continue;
                }

                const { ok, notifyPromise } = await executeSaveIo(name, state, op);
                for (const resolve of op.resolvers) {
                    void notifyPromise.then(() => resolve(ok));
                }
            }
        } finally {
            state.running = false;
            cleanupIfIdle(name, state);
        }
    }

    /**
     * Schedules or immediately flushes a save for the given book.
     * Debounced edits coalesce with each other; immediate saves are strictly queued in FIFO order.
     * @param {string} name
     * @param {any} data
     * @param {{ immediately?: boolean }} [options]
     * @returns {Promise<boolean>}
     */
    function save(name, data, { immediately = false } = {}) {
        if (!name || !data) {
            return Promise.resolve(false);
        }

        const payload = JSON.stringify({ name, data });
        const snapshot = JSON.parse(payload).data;
        const state = getOrCreateState(name);

        state.revision += 1;
        const rev = state.revision;

        onCacheSet?.(name, snapshot);

        if (immediately) {
            // An explicit immediate save supersedes any older unsent debounced edit.
            clearBookTimer(state);
            state.debouncedSave = null;

            return new Promise((resolve) => {
                state.queue.push({
                    kind: 'save',
                    revision: rev,
                    data: snapshot,
                    payload,
                    resolvers: [resolve],
                });
                startDrain(name, state);
            });
        }

        // Ordinary debounced edits coalesce only with other debounced edits, never discarding queued immediate saves.
        clearBookTimer(state);
        state.debouncedSave = {
            revision: rev,
            data: snapshot,
            payload,
        };
        state.timer = setTimeout(() => {
            state.timer = null;
            startDrain(name, state);
        }, debounceMs);

        return Promise.resolve(true);
    }

    /**
     * Runs a serialized read-modify-write operation on a single book after prior writes complete.
     * @template T
     * @param {string} name
     * @param {(helpers: { commitSave: (data: any) => Promise<boolean> }) => Promise<T>} run
     * @returns {Promise<T>}
     */
    function runSerialized(name, run) {
        const state = getOrCreateState(name);
        state.revision += 1;
        const rev = state.revision;

        return new Promise((resolve, reject) => {
            state.queue.push({
                kind: 'custom',
                revision: rev,
                run,
                resolve,
                reject,
            });
            startDrain(name, state);
        });
    }

    /**
     * Serializes a book deletion behind any in-flight work and cancels unsent saves.
     * @param {string} name
     * @param {(name: string) => Promise<boolean>} performDelete
     * @returns {Promise<boolean>}
     */
    function deleteBook(name, performDelete) {
        if (!name) {
            return Promise.resolve(false);
        }

        const state = getOrCreateState(name);
        state.revision += 1;
        const rev = state.revision;

        clearBookTimer(state);
        state.debouncedSave = null;

        // Cancel any unsent queued save ops preceding this deletion.
        if (state.queue.length > 0) {
            const remaining = [];
            for (const op of state.queue) {
                if (op.kind === 'save') {
                    for (const resolve of op.resolvers) {
                        resolve(false);
                    }
                } else {
                    remaining.push(op);
                }
            }
            state.queue = remaining;
        }

        return new Promise((resolve) => {
            state.queue.push({
                kind: 'delete',
                revision: rev,
                performDelete,
                resolvers: [resolve],
            });
            startDrain(name, state);
        });
    }

    /**
     * Cancels any unsent debounced save for a specific book.
     * @param {string} name
     */
    function cancelPending(name) {
        const state = books.get(name);
        if (!state) {
            return;
        }
        clearBookTimer(state);
        state.debouncedSave = null;
        cleanupIfIdle(name, state);
    }

    return {
        save,
        runSerialized,
        deleteBook,
        cancelPending,
        getActiveBookCount: () => books.size,
    };
}
