import { describe, test, expect } from '@jest/globals';
import { getMessageDepth } from '../public/scripts/util/message-depth.js';
import { getStreamingRenderInterval, HIDDEN_STREAMING_MIN_INTERVAL_MS } from '../public/scripts/util/streaming-render-policy.js';

/**
 * Reference implementation matching upstream SillyTavern 1.20's slice/filter scan (#6193):
 * hidden messages do not count towards depth, but have a depth equal to visible messages after them.
 * @param {{ is_system?: boolean }[]} chat
 * @param {number|string|undefined} messageId
 * @returns {number|undefined}
 */
function legacyGetMessageDepth(chat, messageId) {
    if (messageId === null || messageId === undefined || typeof messageId === 'boolean') {
        return undefined;
    }
    if (typeof messageId === 'string' && messageId.trim() === '') {
        return undefined;
    }
    const index = Number(messageId);
    const isChatMessage = Number.isInteger(index) && index >= 0 && index < chat.length;
    return isChatMessage ? chat.slice(index + 1).filter(x => !x.is_system).length : undefined;
}

describe('getMessageDepth', () => {
    test('counts only non-system messages strictly after target index, including for hidden messages', () => {
        const messages = [
            { mes: 'u0' },
            { mes: 's1', is_system: true },
            { mes: 'a2', is_system: false },
            { mes: 's3', is_system: true },
            { mes: 'a4' },
        ];
        expect(getMessageDepth(messages, 0)).toBe(2);
        expect(getMessageDepth(messages, '0')).toBe(2);
        expect(getMessageDepth(messages, 1)).toBe(2);
        expect(getMessageDepth(messages, 2)).toBe(1);
        expect(getMessageDepth(messages, '2')).toBe(1);
        expect(getMessageDepth(messages, 3)).toBe(1);
        expect(getMessageDepth(messages, 4)).toBe(0);
    });

    test('returns undefined for transient, out-of-bounds, null, boolean, or non-integer IDs', () => {
        const messages = [{ mes: 'first' }, { mes: 'second' }];
        for (const badId of [undefined, null, '', '   ', false, true, -1, '-1', 2, 99, 0.5, NaN, Infinity, 'abc']) {
            expect(getMessageDepth(messages, badId)).toBeUndefined();
        }
        expect(getMessageDepth(null, 0)).toBeUndefined();
    });

    test('streams last message in O(1) without reading preceding history elements', () => {
        let prefixReads = 0;
        const messages = Array.from({ length: 1000 }, (_, i) => {
            if (i < 999) {
                return new Proxy({ is_system: false }, {
                    get(target, prop) {
                        prefixReads++;
                        return target[prop];
                    },
                });
            }
            return { is_system: false };
        });

        expect(getMessageDepth(messages, 999)).toBe(0);
        expect(prefixReads).toBe(0);
    });

    test('matches legacy full-array formula across randomized chat histories', () => {
        let state = 0x12345678;
        const nextRand = () => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return state / 0x100000000;
        };

        for (let trial = 0; trial < 200; trial++) {
            const length = Math.floor(nextRand() * 40);
            const chat = Array.from({ length }, () => ({
                is_system: nextRand() < 0.3,
            }));
            for (const candidate of [-1, 0, Math.floor(length / 2), length - 1, length, undefined, String(Math.max(0, length - 1))]) {
                expect(getMessageDepth(chat, candidate)).toBe(legacyGetMessageDepth(chat, candidate));
            }
        }
    });
});

describe('getStreamingRenderInterval', () => {
    test('preserves exact foreground interval and clamps hidden interval to at least 250ms', () => {
        const base30Fps = 1000 / 30;
        expect(getStreamingRenderInterval({ baseInterval: base30Fps, hidden: false })).toBe(base30Fps);
        expect(getStreamingRenderInterval({ baseInterval: base30Fps, hidden: true })).toBe(HIDDEN_STREAMING_MIN_INTERVAL_MS);
    });

    test('never accelerates slower user-configured FPS when hidden', () => {
        expect(getStreamingRenderInterval({ baseInterval: 500, hidden: false })).toBe(500);
        expect(getStreamingRenderInterval({ baseInterval: 500, hidden: true })).toBe(500);
    });

    test('retains Stopwatch fallback semantics for invalid or non-finite intervals', () => {
        expect(getStreamingRenderInterval({ baseInterval: 1, hidden: false })).toBe(1);
        expect(getStreamingRenderInterval({ baseInterval: 1, hidden: true })).toBe(HIDDEN_STREAMING_MIN_INTERVAL_MS);
        expect(getStreamingRenderInterval({ baseInterval: NaN, hidden: false, currentInterval: 20 })).toBe(20);
        expect(getStreamingRenderInterval({ baseInterval: -5, hidden: false, currentInterval: 0 })).toBe(1);
    });
});
