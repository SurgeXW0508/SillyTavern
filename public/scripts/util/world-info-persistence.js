/**
 * Lightweight per-book World Info persistence coordinator.
 *
 * Guarantees within a single browser instance:
 * - Independent debounce timers and concurrent I/O across different books.
 * - Strict sequential execution of saves, deletes, and read-modify-write operations
 *   for the same book so older writes cannot overwrite newer ones or resurrect deleted books.
 * - Debounced ordinary edits coalesce with each other; explicit `immediately: true`
 *   saves are queued in FIFO order and never silently discarded.
 * - Structural epoch guard (`tagLoadedData` + `runSerialized`): a stale object loaded
 *   before (or submitted during) an in-flight structural mutation like Move is rejected
 *   with a conflict signal instead of silently overwriting the structural change.
 * - External post-save notifications (`WORLDINFO_UPDATED`) are decoupled from the per-book
 *   I/O lock so listeners calling `saveWorldInfo` on the same book never deadlock.
 * - Stale failure isolation and automatic per-book state cleanup once idle.
 *
 * Scope: single browser instance; concurrent cross-device edits to the same book are out of scope.
 */

/**
 * @typedef {{ kind: 'save', revision: number, expectedEpoch: number, data: any, payload: string, resolvers: Array<(ok: boolean) => void> }} SaveOp
 * @typedef {{ kind: 'delete', revision: number, performDelete: (name: string) => Promise<boolean>, resolvers: Array<(ok: boolean) => void> }} DeleteOp
 * @typedef {{ kind: 'custom', revision: number, run: (helpers: { commitSave: (data: any) => Promise<boolean> }) => Promise<any>, resolve: (value: any) => void, reject: (err: unknown) => void }} CustomOp
 * @typedef {SaveOp | DeleteOp | CustomOp} QueueOp
 *
 * @typedef {object} BookState
 * @property {number} revision
 * @property {QueueOp[]} queue
 * @property {{ revision: number, expectedEpoch: number, data: any, payload: string } | null} debouncedSave
 * @property {ReturnType<typeof setTimeout> | null} timer
 * @property {boolean} running
 * @property {boolean} inStructuralWrite
 */

/**
 * @param {object} options
 * @param {(name: string, data: any, payload: string) => Promise<boolean>} options.onSave
 * @param {(name: string, data: any, meta: { isLatest: boolean }) => Promise<void> | void} [options.onSaveSuccess]
 * @param {(name: string, data: any, meta: { isLatest: boolean, error: unknown }) => void} [options.onSaveFailure]
 * @param {(name: string) => void} [options.onConflict]
 * @param {(name: string, data: any) => void} [options.onCacheSet]
 * @param {(name: string) => void} [options.onCacheDelete]
 * @param {number} [options.debounceMs=1000]
 */
export function createWorldInfoPersistence({
    onSave,
    onSaveSuccess,
    onSaveFailure,
    onConflict,
    onCacheSet,
    onCacheDelete,
    debounceMs = 1000,
}) {
    /** @type {Map<string, BookState>} */
    const books = new Map();
    /** @type {Map<string, number>} */
    const structuralEpochs = new Map();
    /** @type {WeakMap<object, { name: string, epoch: number }>} */
    const taggedDataEpochs = new WeakMap();

    const getEpoch = (name) => structuralEpochs.get(name) ?? 0;

    /**
     * Associates a loaded/cached book object reference with the book's current structural epoch.
     * @param {string} name
     * @param {any} data
     */
    function tagLoadedData(name, data) {
        if (name && data && typeof data === 'object') {
            taggedDataEpochs.set(data, { name, epoch: getEpoch(name) });
        }
    }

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
                inStructuralWrite: false,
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
        if (!state.running && !state.inStructuralWrite && state.timer === null && state.debouncedSave === null && state.queue.length === 0) {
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
     * Fires post-save notifications decoupled from `state.running` so re-entrant saves never deadlock.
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
            return { ok: true, notifyPromise: scheduleSaveSuccessNotification(name, op.data, isLatest) };
        }

        onSaveFailure?.(name, op.data, { isLatest, error });
        return { ok: false, notifyPromise: Promise.resolve() };
    }

    /**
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
            return { kind: 'save', revision: d.revision, expectedEpoch: d.expectedEpoch, data: d.data, payload: d.payload, resolvers: [] };
        }

        const head = state.queue[0];
        if (debounceReady && state.debouncedSave.revision < head.revision) {
            const d = state.debouncedSave;
            state.debouncedSave = null;
            return { kind: 'save', revision: d.revision, expectedEpoch: d.expectedEpoch, data: d.data, payload: d.payload, resolvers: [] };
        }

        if (head.kind === 'custom') {
            // Commit pending explicit saves ahead of a queued custom RMW op (before any delete)
            // so the RMW op reads and merges on top of those writes instead of being clobbered.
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
        if (!state.running) {
            void drain(name, state);
        }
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
                    if (ok) {
                        structuralEpochs.set(name, getEpoch(name) + 1);
                        if (isLatest) {
                            onCacheDelete?.(name);
                        }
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
                        const prevEpoch = getEpoch(name);
                        const nextEpoch = prevEpoch + 1;
                        structuralEpochs.set(name, nextEpoch);

                        state.revision += 1;
                        const commitRev = state.revision;
                        onCacheSet?.(name, snapshot);

                        if (state.debouncedSave && state.debouncedSave.revision <= baseRevision) {
                            clearBookTimer(state);
                            state.debouncedSave = null;
                        }

                        const { ok, notifyPromise } = await executeSaveIo(name, state, {
                            revision: commitRev,
                            data: snapshot,
                            payload,
                        });
                        if (!ok) {
                            structuralEpochs.set(name, prevEpoch);
                        }
                        notifications.push(notifyPromise);
                        return ok;
                    };

                    state.inStructuralWrite = true;
                    try {
                        const result = await op.run({ commitSave });
                        const allNotified = notifications.length > 0 ? Promise.all(notifications) : Promise.resolve();
                        void allNotified.then(() => op.resolve(result));
                    } catch (err) {
                        op.reject(err);
                    } finally {
                        state.inStructuralWrite = false;
                    }
                    continue;
                }

                if (op.expectedEpoch !== getEpoch(name)) {
                    onConflict?.(name);
                    for (const resolve of op.resolvers) {
                        resolve(false);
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
     * Checks whether `data` is stale relative to a structural mutation (in-flight or completed).
     * @param {string} name
     * @param {any} data
     * @param {BookState | undefined} state
     * @returns {boolean}
     */
    function isStaleAgainstStructuralMutation(name, data, state) {
        const currentEpoch = getEpoch(name);
        const tag = (data && typeof data === 'object') ? taggedDataEpochs.get(data) : undefined;
        const matchesCurrentEpoch = tag?.name === name && tag.epoch === currentEpoch;
        if (state?.inStructuralWrite && !matchesCurrentEpoch) {
            return true;
        }
        if (tag && tag.name === name && tag.epoch < currentEpoch) {
            return true;
        }
        return false;
    }

    /**
     * Schedules or immediately flushes a save for the given book.
     * @param {string} name
     * @param {any} data
     * @param {{ immediately?: boolean }} [options]
     * @returns {Promise<boolean>}
     */
    function save(name, data, { immediately = false } = {}) {
        if (!name || !data) {
            return Promise.resolve(false);
        }

        const existingState = books.get(name);
        if (isStaleAgainstStructuralMutation(name, data, existingState)) {
            onConflict?.(name);
            return Promise.resolve(false);
        }

        const payload = JSON.stringify({ name, data });
        const snapshot = JSON.parse(payload).data;
        const state = getOrCreateState(name);

        state.revision += 1;
        const rev = state.revision;
        const expectedEpoch = getEpoch(name);

        onCacheSet?.(name, snapshot);
        tagLoadedData(name, data);

        if (immediately) {
            clearBookTimer(state);
            state.debouncedSave = null;

            return new Promise((resolve) => {
                state.queue.push({
                    kind: 'save',
                    revision: rev,
                    expectedEpoch,
                    data: snapshot,
                    payload,
                    resolvers: [resolve],
                });
                startDrain(name, state);
            });
        }

        clearBookTimer(state);
        state.debouncedSave = {
            revision: rev,
            expectedEpoch,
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
        tagLoadedData,
        getActiveBookCount: () => books.size,
    };
}
