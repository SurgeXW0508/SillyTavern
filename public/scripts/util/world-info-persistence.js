/**
 * Lightweight per-book World Info persistence coordinator.
 *
 * Guarantees within a single browser instance:
 * - Independent debounce timers and concurrent I/O across different books.
 * - Strict sequential execution of saves and deletes for the same book so a slow
 *   older write can never overwrite a newer write or resurrect a deleted book.
 * - Immutable JSON snapshots captured at save call time.
 * - Stale failure isolation: a failed older write does not clear cache owned by a newer revision.
 * - Automatic per-book state cleanup once idle.
 */

/**
 * @typedef {object} BookState
 * @property {number} revision
 * @property {ReturnType<typeof setTimeout> | null} timer
 * @property {{ revision: number, data: any, payload: string, resolvers: Array<(ok: boolean) => void> } | null} queuedSave
 * @property {{ revision: number, performDelete: (name: string) => Promise<boolean>, resolvers: Array<(ok: boolean) => void> } | null} queuedDelete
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
                timer: null,
                queuedSave: null,
                queuedDelete: null,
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
        if (!state.running && state.timer === null && state.queuedSave === null && state.queuedDelete === null) {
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
                const saveReady = state.queuedSave !== null && state.timer === null;
                const deleteReady = state.queuedDelete !== null;

                if (!saveReady && !deleteReady) {
                    break;
                }

                const runDeleteNext = deleteReady && (!saveReady || state.queuedDelete.revision < state.queuedSave.revision);

                if (runDeleteNext) {
                    const op = state.queuedDelete;
                    state.queuedDelete = null;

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

                const op = state.queuedSave;
                state.queuedSave = null;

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
                    try {
                        await onSaveSuccess?.(name, op.data, { isLatest });
                    } catch (err) {
                        console.error(`[WI] Post-save hook failed for "${name}":`, err);
                    }
                } else {
                    onSaveFailure?.(name, op.data, { isLatest, error });
                }

                for (const resolve of op.resolvers) {
                    resolve(ok);
                }
            }
        } finally {
            state.running = false;
            cleanupIfIdle(name, state);
        }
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

        const payload = JSON.stringify({ name, data });
        const snapshot = JSON.parse(payload).data;
        const state = getOrCreateState(name);

        state.revision += 1;
        const rev = state.revision;

        onCacheSet?.(name, snapshot);
        clearBookTimer(state);

        const prevResolvers = state.queuedSave?.resolvers ?? [];
        const entry = {
            revision: rev,
            data: snapshot,
            payload,
            resolvers: prevResolvers,
        };
        state.queuedSave = entry;

        if (immediately) {
            return new Promise((resolve) => {
                entry.resolvers.push(resolve);
                startDrain(name, state);
            });
        }

        // If an earlier immediate caller was coalesced into this newer revision,
        // do not delay its resolution behind a fresh debounce window.
        if (prevResolvers.length > 0) {
            startDrain(name, state);
            return Promise.resolve(true);
        }

        state.timer = setTimeout(() => {
            state.timer = null;
            startDrain(name, state);
        }, debounceMs);

        return Promise.resolve(true);
    }

    /**
     * Serializes a book deletion behind any in-flight save and cancels unsent saves.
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

        if (state.queuedSave !== null) {
            const cancelledResolvers = state.queuedSave.resolvers;
            state.queuedSave = null;
            for (const resolve of cancelledResolvers) {
                resolve(false);
            }
        }

        const prevResolvers = state.queuedDelete?.resolvers ?? [];
        return new Promise((resolve) => {
            state.queuedDelete = {
                revision: rev,
                performDelete,
                resolvers: [...prevResolvers, resolve],
            };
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
        if (state.queuedSave !== null) {
            const cancelledResolvers = state.queuedSave.resolvers;
            state.queuedSave = null;
            for (const resolve of cancelledResolvers) {
                resolve(false);
            }
        }
        cleanupIfIdle(name, state);
    }

    return {
        save,
        deleteBook,
        cancelPending,
        getActiveBookCount: () => books.size,
    };
}
