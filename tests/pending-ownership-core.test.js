import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setConfigFilePath } from '../src/util.js';

process.env.SILLYTAVERN_PERFORMANCE_USEDISKCACHE = 'true';
process.env.SILLYTAVERN_BACKUPS_CHAT_ENABLED = 'false';
process.env.SILLYTAVERN_BACKUPS_CHAT_MAXTOTALBACKUPS = '-1';
process.env.SILLYTAVERN_BACKUPS_CHAT_THROTTLEINTERVAL = '0';
process.env.SILLYTAVERN_BACKUPS_CHAT_CHECKINTEGRITY = 'true';

/** @type {import('../src/endpoints/characters.js')} */
let charactersModule;
/** @type {import('../src/endpoints/chats.js')} */
let chatsModule;

function getFinalRouteHandler(router, method, routePath) {
    const layer = router.stack.find(
        item => item.route?.path === routePath && item.route?.methods?.[method.toLowerCase()],
    );
    return layer?.route?.stack?.at(-1)?.handle;
}

async function invokeHandler(handler, request) {
    let statusCode = 200;
    let payload;
    const response = {
        status(code) {
            statusCode = code;
            return this;
        },
        sendStatus(code) {
            statusCode = code;
            return this;
        },
        send(data) {
            payload = data;
            return this;
        },
        json(data) {
            payload = data;
            return this;
        },
    };
    await handler(request, response);
    return { statusCode, payload };
}

function extractJsFunction(src, marker) {
    const start = src.indexOf(marker);
    if (start < 0) {
        throw new Error(`Marker not found: ${marker}`);
    }
    const openParen = src.indexOf('(', start);
    let parenDepth = 0;
    let bodyStart = -1;
    for (let i = openParen; i < src.length; i++) {
        if (src[i] === '(') {
            parenDepth += 1;
        } else if (src[i] === ')') {
            parenDepth -= 1;
            if (parenDepth === 0) {
                bodyStart = src.indexOf('{', i);
                break;
            }
        }
    }
    if (bodyStart <= openParen) {
        throw new Error(`Body start not found for: ${marker}`);
    }
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inLineComment = false;
    let inBlockComment = false;
    /** @type {number[]} */
    const templateBraceDepths = [];
    let inTemplate = false;

    for (let i = bodyStart; i < src.length; i++) {
        const ch = src[i];
        const next = src[i + 1];

        if (inLineComment) {
            if (ch === '\n') inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i += 1;
            }
            continue;
        }
        if (inSingle) {
            if (ch === '\\') { i += 1; continue; }
            if (ch === '\'') inSingle = false;
            continue;
        }
        if (inDouble) {
            if (ch === '\\') { i += 1; continue; }
            if (ch === '"') inDouble = false;
            continue;
        }
        if (inTemplate) {
            if (ch === '\\') { i += 1; continue; }
            if (ch === '`') {
                inTemplate = false;
                continue;
            }
            if (ch === '$' && next === '{') {
                inTemplate = false;
                depth += 1;
                templateBraceDepths.push(depth);
                i += 1;
                continue;
            }
            continue;
        }

        if (ch === '/' && next === '/') {
            inLineComment = true;
            i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            i += 1;
            continue;
        }
        if (ch === '\'') {
            inSingle = true;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            continue;
        }
        if (ch === '`') {
            inTemplate = true;
            continue;
        }

        if (ch === '{') {
            depth += 1;
        } else if (ch === '}') {
            if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === depth) {
                templateBraceDepths.pop();
                depth -= 1;
                inTemplate = true;
                continue;
            }
            depth -= 1;
            if (depth === 0) {
                const raw = src.slice(start, i + 1);
                return raw.startsWith('export ') ? raw.slice('export '.length) : raw;
            }
        }
    }
    throw new Error(`Failed to extract ${marker}`);
}

async function createChatSaveVmHarness() {
    const scriptPath = fileURLToPath(new URL('../public/script.js', import.meta.url));
    const scriptSource = fs.readFileSync(scriptPath, 'utf8');
    const saveChatCode = extractJsFunction(scriptSource, 'export async function saveChat(');
    const withChatSaveLockCode = extractJsFunction(scriptSource, 'export async function withChatSaveLock(');
    const saveChatConditionalCode = extractJsFunction(scriptSource, 'export async function saveChatConditional(');

    const state = {
        chat: [{ mes: 'Alice edited floor' }],
        selected_group: null,
        /** @type {number|string|undefined} */
        this_chid: '1',
        characters: [
            { avatar: 'Zoe.png', chat: 'zoe-main', name: 'Zoe' },
            { avatar: 'Alice.png', chat: 'main', name: 'Alice' },
            { avatar: 'Bob.png', chat: 'main', name: 'Bob' },
        ],
        chat_metadata: { integrity: 'hash-a' },
        name1: 'User',
        name2: 'Alice',
        neutralCharacterName: 'System',
        isChatSaving: false,
        isChatLoading: false,
        chatLoadFailed: false,
        areChatSavesPaused: false,
        chatLoadCount: 0,
        nextSaveLockToken: 0,
        activeSaveLockToken: 0,
        saveChatHardTimeout: 60000,
        reloads: 0,
        fetchRequests: [],
        nextFetchOk: true,
        customFetchHandler: null,
        popupHandler: async () => '',
        tokenCacheSaved: 0,
        itemizedSaved: [],
        waitHook: null,
    };

    const vmModule = await import('node:vm');
    const context = vmModule.createContext({
        console: { warn: () => {}, error: () => {}, trace: () => {} },
        Date,
        Error,
        Array,
        Object,
        Boolean,
        Math,
        JSON,
        Promise,
        setTimeout,
        clearTimeout,
        DEFAULT_SAVE_EDIT_TIMEOUT: 1000,
        get SAVE_CHAT_HARD_TIMEOUT() { return state.saveChatHardTimeout; },
        get chat() { return state.chat; },
        get selected_group() { return state.selected_group; },
        get this_chid() { return state.this_chid; },
        get characters() { return state.characters; },
        get chat_metadata() { return state.chat_metadata; },
        get name1() { return state.name1; },
        get name2() { return state.name2; },
        get neutralCharacterName() { return state.neutralCharacterName; },
        get isChatSaving() { return state.isChatSaving; },
        set isChatSaving(val) { state.isChatSaving = val; },
        get isChatLoading() { return state.isChatLoading; },
        set isChatLoading(val) { state.isChatLoading = val; },
        get chatLoadFailed() { return state.chatLoadFailed; },
        set chatLoadFailed(val) { state.chatLoadFailed = val; },
        get areChatSavesPaused() { return state.areChatSavesPaused; },
        set areChatSavesPaused(val) { state.areChatSavesPaused = val; },
        get nextSaveLockToken() { return state.nextSaveLockToken; },
        set nextSaveLockToken(val) { state.nextSaveLockToken = val; },
        get activeSaveLockToken() { return state.activeSaveLockToken; },
        set activeSaveLockToken(val) { state.activeSaveLockToken = val; },
        getActiveSaveLockToken: () => state.activeSaveLockToken,
        watchChatLoads: () => {
            const loadNumber = state.chatLoadCount;
            return () => loadNumber !== state.chatLoadCount;
        },
        reloadAfterChatLoadError: async () => {
            state.chatLoadFailed = true;
            state.reloads += 1;
            return false;
        },
        getCurrentChatId: () => state.selected_group ? 'group-chat' : state.characters[state.this_chid]?.chat,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        compressRequest: async (req) => {
            if (state.customCompressHook) {
                await state.customCompressHook(req);
            }
            return req;
        },
        cancelDebouncedChatSave: () => {},
        Number,
        waitUntilCondition: async (cond) => {
            if (state.waitHook) {
                await state.waitHook();
            }
            if (!cond()) {
                throw new Error('Timed out');
            }
        },
        fetch: async (url, init) => {
            if (state.customFetchHandler) {
                return await state.customFetchHandler(url, init);
            }
            state.fetchRequests.push({ url, body: JSON.parse(init.body) });
            if (state.nextFetchOk) {
                return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
            }
            return { ok: false, status: 500, json: async () => ({ error: 'disk full' }) };
        },
        saveGroupChat: async () => true,
        saveTokenCache: () => { state.tokenCacheSaved += 1; },
        saveItemizedPrompts: (id) => { state.itemizedSaved.push(id); },
        toastr: { error: () => {}, warning: () => {}, info: () => {}, success: () => {} },
        t: (strings) => Array.isArray(strings) ? strings.join('') : String(strings),
        Popup: { show: { input: async (...args) => await state.popupHandler(...args) } },
        window: { location: { reload: () => { state.reloads += 1; } } },
    });

    vmModule.runInContext(
        `${saveChatCode}\n${withChatSaveLockCode}\n${saveChatConditionalCode}\nglobalThis.fns = { saveChat, withChatSaveLock, saveChatConditional };`,
        context,
    );
    return { state, fns: context.fns };
}

async function createBranchAndGroupVmHarness() {
    const scriptPath = fileURLToPath(new URL('../public/script.js', import.meta.url));
    const groupChatsPath = fileURLToPath(new URL('../public/scripts/group-chats.js', import.meta.url));
    const bookmarksPath = fileURLToPath(new URL('../public/scripts/bookmarks.js', import.meta.url));
    const utilsPath = fileURLToPath(new URL('../public/scripts/utils.js', import.meta.url));
    const { debounce_timeout: realDebounceTimeout } = await import('../public/scripts/constants.js');
    const scriptSource = fs.readFileSync(scriptPath, 'utf8');
    const groupChatsSource = fs.readFileSync(groupChatsPath, 'utf8');
    const bookmarksSource = fs.readFileSync(bookmarksPath, 'utf8');
    const utilsSource = fs.readFileSync(utilsPath, 'utf8');

    const saveChatCode = extractJsFunction(scriptSource, 'export async function saveChat(');
    const withChatSaveLockCode = extractJsFunction(scriptSource, 'export async function withChatSaveLock(');
    const saveChatConditionalCode = extractJsFunction(scriptSource, 'export async function saveChatConditional(');
    const selectCharacterByIdCode = extractJsFunction(scriptSource, 'export async function selectCharacterById(');
    const postGroupChatSaveCode = extractJsFunction(groupChatsSource, 'async function postGroupChatSave(');
    const sendBoundGroupChatSaveCode = extractJsFunction(groupChatsSource, 'async function sendBoundGroupChatSave(');
    const saveGroupChatCode = extractJsFunction(groupChatsSource, 'async function saveGroupChat(');
    const saveGroupBookmarkChatCode = extractJsFunction(groupChatsSource, 'export async function saveGroupBookmarkChat(');
    const captureOriginCode = extractJsFunction(bookmarksSource, 'function captureBookmarkOriginContext(');
    const getExistingChatNamesCode = extractJsFunction(bookmarksSource, 'async function getExistingChatNames(');
    const getBookmarkNameCode = extractJsFunction(bookmarksSource, 'async function getBookmarkName(');
    const getBranchChatSnapshotCode = extractJsFunction(bookmarksSource, 'function getBranchChatSnapshot(');
    const createBranchCode = extractJsFunction(bookmarksSource, 'export async function createBranch(');
    const createNewBookmarkCode = extractJsFunction(bookmarksSource, 'export async function createNewBookmark(');
    const updateBookmarkDisplayCode = extractJsFunction(bookmarksSource, 'export function updateBookmarkDisplay(');
    const branchChatCode = extractJsFunction(bookmarksSource, 'export async function branchChat(');
    const waitUntilConditionCode = extractJsFunction(utilsSource, 'export async function waitUntilCondition(');

    const aliceOriginalMessage = { mes: 'Alice branch floor 0', extra: {} };
    const state = {
        realDebounceTimeout,
        defaultSaveEditTimeout: realDebounceTimeout.relaxed,
        debounce_timeout: { ...realDebounceTimeout },
        aliceOriginalMessage,
        chat: [aliceOriginalMessage],
        selected_group: null,
        this_chid: 0,
        characters: [
            { avatar: 'Alice.png', chat: 'Alice - Main', name: 'Alice' },
            { avatar: 'Bob.png', chat: 'Bob - Main', name: 'Bob' },
        ],
        groups: [
            { id: 'grp-1', name: 'Party', chat_id: 'group-chat-a', chats: ['group-chat-a'] },
        ],
        chat_metadata: { integrity: 'alice-meta', note: 'from-alice' },
        name2: 'Alice',
        neutralCharacterName: 'System',
        isChatSaving: false,
        isChatLoading: false,
        chatLoadFailed: false,
        areChatSavesPaused: false,
        chatLoadCount: 0,
        nextSaveLockToken: 0,
        activeSaveLockToken: 0,
        saveChatHardTimeout: 60000,
        is_group_generating: false,
        is_send_press: false,
        saveMode: 'conflict',
        requests: [],
        openedCharacterChats: [],
        openedGroupChats: [],
        editedGroups: [],
        itemizedSaved: [],
        tokenCacheSaved: 0,
        domBookmarkUpdates: [],
        infoToasts: [],
        warningToasts: [],
        errorToasts: [],
        successToasts: [],
        lockObservedDuringInitialFetch: false,
        chidAfterBlockedUiSwitch: null,
        onInitialConflictSave: null,
        customCompressHook: null,
        customFetchHook: null,
        checkpointPopupResult: undefined,
        popupResult: 'OVERWRITE',
    };

    const vmModule = await import('node:vm');
    const context = vmModule.createContext({
        console: { warn: () => {}, error: () => {}, trace: () => {} },
        Date,
        Error,
        Array,
        Object,
        Boolean,
        Number,
        String,
        RegExp,
        Math,
        JSON,
        Promise,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        structuredClone,
        get DEFAULT_SAVE_EDIT_TIMEOUT() { return state.defaultSaveEditTimeout; },
        get SAVE_CHAT_HARD_TIMEOUT() { return state.saveChatHardTimeout; },
        get debounce_timeout() { return state.debounce_timeout; },
        get chat() { return state.chat; },
        get selected_group() { return state.selected_group; },
        set selected_group(v) { state.selected_group = v; },
        get this_chid() { return state.this_chid; },
        set this_chid(v) { state.this_chid = v; },
        get characters() { return state.characters; },
        get groups() { return state.groups; },
        get chat_metadata() { return state.chat_metadata; },
        get name2() { return state.name2; },
        get neutralCharacterName() { return state.neutralCharacterName; },
        get isChatSaving() { return state.isChatSaving; },
        set isChatSaving(v) { state.isChatSaving = v; },
        get isChatLoading() { return state.isChatLoading; },
        set isChatLoading(v) { state.isChatLoading = v; },
        get chatLoadFailed() { return state.chatLoadFailed; },
        set chatLoadFailed(v) { state.chatLoadFailed = v; },
        get areChatSavesPaused() { return state.areChatSavesPaused; },
        set areChatSavesPaused(v) { state.areChatSavesPaused = v; },
        get nextSaveLockToken() { return state.nextSaveLockToken; },
        set nextSaveLockToken(v) { state.nextSaveLockToken = v; },
        get activeSaveLockToken() { return state.activeSaveLockToken; },
        set activeSaveLockToken(v) { state.activeSaveLockToken = v; },
        getActiveSaveLockToken: () => state.activeSaveLockToken,
        watchChatLoads: () => {
            const loadNumber = state.chatLoadCount;
            return () => loadNumber !== state.chatLoadCount;
        },
        startChatOpen: () => () => false,
        setChatLoading: (v) => { state.isChatLoading = v; },
        startChatLoad: () => { state.chatLoadCount += 1; },
        reloadAfterChatLoadError: async () => {
            state.chatLoadFailed = true;
            return false;
        },
        get is_group_generating() { return state.is_group_generating; },
        get is_send_press() { return state.is_send_press; },
        getCurrentChatId: () => state.selected_group
            ? (state.groups.find(g => g.id === state.selected_group)?.chat_id ?? '')
            : (state.characters[state.this_chid]?.chat ?? ''),
        getCurrentChatDetails: () => ({
            sessionName: state.selected_group
                ? (state.groups.find(g => g.id === state.selected_group)?.chat_id ?? '')
                : (state.characters[state.this_chid]?.chat ?? ''),
        }),
        getUniqueName: (base, existsFn, { nameBuilder, startIndex = 1 }) => {
            for (let i = startIndex; i < 100; i++) {
                const candidate = nameBuilder(base, i);
                if (!existsFn(candidate)) {
                    return candidate;
                }
            }
            return null;
        },
        uuidv4: () => 'branch-uuid-1',
        syncSwipeToMes: () => true,
        renderTemplateAsync: async () => '<div>checkpoint</div>',
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        compressRequest: async (req) => {
            if (state.customCompressHook) {
                await state.customCompressHook(req);
            }
            return req;
        },
        cancelDebouncedChatSave: () => {},
        saveTokenCache: () => { state.tokenCacheSaved += 1; },
        $: (selector) => {
            const attrs = new Map();
            const flagAttrs = new Map();
            return {
                attr(key, val) {
                    if (val === undefined) {
                        return attrs.get(key);
                    }
                    attrs.set(key, val);
                    state.domBookmarkUpdates.push({ selector, key, val });
                    return this;
                },
                find() {
                    return {
                        attr(k, v) {
                            flagAttrs.set(k, v);
                        },
                        data() {
                            return 'Open checkpoint';
                        },
                    };
                },
            };
        },
        fetch: async (url, init) => {
            const body = JSON.parse(init.body);
            if (state.customFetchHook) {
                const customRes = await state.customFetchHook(url, body);
                if (customRes !== undefined) {
                    state.requests.push({ url, body, lockHeldDuringFetch: state.isChatSaving });
                    return customRes;
                }
            }
            state.requests.push({ url, body, lockHeldDuringFetch: state.isChatSaving });
            if (url === '/api/characters/chats') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ 0: { file_name: 'Alice - Main.jsonl' } }),
                };
            }
            if (state.saveMode === 'ok') {
                return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
            }
            if (state.saveMode === 'http500') {
                return {
                    ok: false,
                    status: 500,
                    statusText: 'Internal Server Error',
                    json: async () => ({ error: 'disk full' }),
                };
            }
            if (!body.force) {
                if (state.onInitialConflictSave) {
                    await state.onInitialConflictSave(url, body);
                }
                return {
                    ok: false,
                    status: 400,
                    statusText: 'Bad Request',
                    json: async () => ({ error: 'integrity' }),
                };
            }
            return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
        },
        Popup: {
            show: {
                input: async (title, _body, defaultValue) => {
                    if (title === 'Create Checkpoint') {
                        return state.checkpointPopupResult !== undefined ? state.checkpointPopupResult : defaultValue;
                    }
                    return state.popupResult;
                },
            },
        },
        toastr: {
            error: (msg, title) => { state.errorToasts.push({ msg, title }); },
            warning: (msg, title) => { state.warningToasts.push({ msg, title }); },
            info: (msg) => { state.infoToasts.push(msg); },
            success: (msg, title) => { state.successToasts.push({ msg, title }); },
        },
        t: (strings) => Array.isArray(strings) ? strings.join('') : String(strings),
        window: { location: { reload: () => {} } },
        saveItemizedPrompts: async (name) => { state.itemizedSaved.push(name); },
        openCharacterChat: async (name) => { state.openedCharacterChats.push(name); },
        openGroupChat: async (gid, cid) => { state.openedGroupChats.push({ gid, cid }); },
        editGroup: async (gid) => { state.editedGroups.push(gid); },
        setCharacterId: (id) => { state.this_chid = id; },
        setCharacterName: (n) => { state.name2 = n; },
        resetSelectedGroup: () => { state.selected_group = null; },
        clearChat: async () => { state.chat = []; },
        cancelTtsPlay: () => {},
        getChat: async () => {},
        unshallowCharacter: async () => {},
        select_selected_character: () => {},
    });

    vmModule.runInContext(
        [
            'const bookmarkNameToken = "Checkpoint #";',
            'let selected_button = ""; let this_edit_mes_id;',
            waitUntilConditionCode,
            saveChatCode,
            withChatSaveLockCode,
            saveChatConditionalCode,
            selectCharacterByIdCode,
            postGroupChatSaveCode,
            sendBoundGroupChatSaveCode,
            saveGroupChatCode,
            saveGroupBookmarkChatCode,
            captureOriginCode,
            getExistingChatNamesCode,
            getBookmarkNameCode,
            getBranchChatSnapshotCode,
            createBranchCode,
            createNewBookmarkCode,
            updateBookmarkDisplayCode,
            branchChatCode,
            'globalThis.fns = { branchChat, createBranch, createNewBookmark, saveChatConditional, selectCharacterById, saveGroupChat, saveGroupBookmarkChat };',
        ].join('\n'),
        context,
    );
    return { state, fns: context.fns };
}

class MockElement {
    constructor(tagName = 'div', classes = [], id = '') {
        this.tagName = tagName.toUpperCase();
        this.nodeType = 1;
        this.id = id;
        this.parentElement = null;
        this.isConnected = true;
        this.children = [];
        this.attributes = new Map();
        this.listeners = new Map();
        this.querySelectorAllCalls = 0;
        this._classes = new Set(classes);
        this.classList = {
            add: (...tokens) => {
                for (const token of tokens) {
                    if (token) this._classes.add(token);
                }
            },
            remove: (...tokens) => {
                for (const token of tokens) {
                    this._classes.delete(token);
                }
            },
            contains: (token) => this._classes.has(token),
        };
    }

    get className() {
        return Array.from(this._classes).join(' ');
    }

    appendChild(child) {
        child.parentElement = this;
        child.isConnected = this.isConnected;
        this.children.push(child);
        return child;
    }

    hasAttribute(name) {
        return this.attributes.has(name);
    }

    getAttribute(name) {
        return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    addEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    contains(other) {
        let cur = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    closest(selector) {
        if (selector === '#chat') {
            let cur = this;
            while (cur) {
                if (cur.id === 'chat') return cur;
                cur = cur.parentElement;
            }
        }
        return null;
    }

    matches(selectorList) {
        const parts = String(selectorList).split(',').map(s => s.trim()).filter(Boolean);
        return parts.some(part => this._matchesSingle(part));
    }

    _matchesSingle(selector) {
        if (selector === '.scroll-reset-container') {
            return this.classList.contains('scroll-reset-container');
        }
        if (selector === '.extraMesButtons>div:not(.mes_button)') {
            return this.tagName === 'DIV'
                && !this.classList.contains('mes_button')
                && Boolean(this.parentElement?.classList.contains('extraMesButtons'));
        }
        const ancestorPairMatch = /^\.([A-Za-z0-9_-]+)\s+\.([A-Za-z0-9_-]+)$/.exec(selector);
        if (ancestorPairMatch) {
            const [, ancestorClass, descendantClass] = ancestorPairMatch;
            if (!this.classList.contains(descendantClass)) return false;
            let ancestor = this.parentElement;
            while (ancestor) {
                if (ancestor.classList.contains(ancestorClass)) return true;
                ancestor = ancestor.parentElement;
            }
            return false;
        }
        if (selector.startsWith('.') && !/[\s>:+[\]()]/.test(selector.slice(1))) {
            const requiredClasses = selector.slice(1).split('.').filter(Boolean);
            return requiredClasses.every(cls => this.classList.contains(cls));
        }
        return false;
    }

    querySelectorAll(selectorList) {
        this.querySelectorAllCalls += 1;
        const results = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.matches(selectorList)) {
                    results.push(child);
                }
                visit(child);
            }
        };
        visit(this);
        return results;
    }
}

beforeAll(async () => {
    setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
    charactersModule = await import('../src/endpoints/characters.js');
    chatsModule = await import('../src/endpoints/chats.js');
});

describe('Pending Ownership Core Fixes (WP-2)', () => {
    let tmpDir;
    let directories;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pending-core-'));
        directories = {
            characters: path.join(tmpDir, 'characters'),
            chats: path.join(tmpDir, 'chats'),
            groups: path.join(tmpDir, 'groups'),
            groupChats: path.join(tmpDir, 'group chats'),
            worlds: path.join(tmpDir, 'worlds'),
        };
        for (const dir of Object.values(directories)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('characters.js promotes DiskCache hit into memoryCache so repeated POST /get avoids re-reading DiskCache', async () => {
        const avatarName = 'DiskPromotedAlice.png';
        fs.writeFileSync(path.join(directories.characters, avatarName), 'placeholder-png-bytes');

        const cardPayload = JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Alice',
                description: 'Curiosity',
                personality: '',
                scenario: '',
                first_mes: 'Hello there!',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: ['wonderland'],
                creator: 'Lewis',
                character_version: '1.0',
                extensions: {
                    talkativeness: 0.5,
                    fav: true,
                    world: '',
                },
            },
        });

        const getItem = jest.fn().mockResolvedValue(cardPayload);
        const setItem = jest.fn().mockResolvedValue(undefined);
        jest.spyOn(charactersModule.diskCache, 'instance').mockResolvedValue(/** @type {any} */ ({
            getItem,
            setItem,
        }));

        const handler = getFinalRouteHandler(charactersModule.router, 'post', '/get');
        expect(typeof handler).toBe('function');

        const first = await invokeHandler(handler, {
            body: { avatar_url: avatarName },
            user: { directories },
        });
        expect(first.statusCode).toBe(200);
        expect(first.payload.name).toBe('Alice');
        expect(first.payload.fav).toBe(true);
        expect(getItem).toHaveBeenCalledTimes(1);

        const second = await invokeHandler(handler, {
            body: { avatar_url: avatarName },
            user: { directories },
        });
        expect(second.statusCode).toBe(200);
        expect(second.payload.name).toBe('Alice');
        expect(getItem).toHaveBeenCalledTimes(1);
    });

    test('chats.js POST /search matches filename, cross-turn queries with match_message, all:true, max, and is_empty', async () => {
        const charChatsDir = path.join(directories.chats, 'Alice');
        fs.mkdirSync(charChatsDir, { recursive: true });

        const filenameHitLines = [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }),
            ...Array.from({ length: 10 }, (_, idx) => JSON.stringify({
                name: 'Alice',
                is_user: false,
                mes: `Unrelated body line ${idx}`,
                send_date: '2026-01-01T00:00:00.000Z',
            })),
        ];
        fs.writeFileSync(path.join(charChatsDir, 'alpha-roadmap-session.jsonl'), filenameHitLines.join('\n'));
        fs.writeFileSync(path.join(charChatsDir, 'header-only-empty.jsonl'), JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }));

        const handler = getFinalRouteHandler(chatsModule.router, 'post', '/search');
        expect(typeof handler).toBe('function');

        const filenameSearch = await invokeHandler(handler, {
            body: { avatar_url: 'Alice.png', query: 'alpha roadmap' },
            user: { directories },
        });
        expect(filenameSearch.statusCode).toBe(200);
        expect(filenameSearch.payload.map(item => item.file_name)).toEqual(['alpha-roadmap-session']);
        expect(filenameSearch.payload[0].is_empty).toBe(false);

        const listAll = await invokeHandler(handler, {
            body: { avatar_url: 'Alice.png', query: '' },
            user: { directories },
        });
        expect(listAll.statusCode).toBe(200);
        const emptyRow = listAll.payload.find(item => item.file_name === 'header-only-empty');
        expect(emptyRow?.is_empty).toBe(true);

        fs.writeFileSync(path.join(charChatsDir, 'body-cross-turn.jsonl'), [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'First turn mentions nebula', send_date: '2026-01-01T00:00:00.000Z' }),
            JSON.stringify({ name: 'User', is_user: true, mes: 'Middle filler', send_date: '2026-01-01T00:01:00.000Z' }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Final turn mentions horizon', send_date: '2026-01-01T00:02:00.000Z' }),
        ].join('\n'));

        fs.writeFileSync(path.join(charChatsDir, 'body-partial.jsonl'), [
            JSON.stringify({ user_name: 'User', character_name: 'Alice', chat_metadata: {} }),
            JSON.stringify({ name: 'Alice', is_user: false, mes: 'Only mentions nebula here', send_date: '2026-01-01T00:00:00.000Z' }),
        ].join('\n'));

        const bodySearch = await invokeHandler(handler, {
            body: { avatar_url: 'Alice.png', query: 'nebula horizon' },
            user: { directories },
        });
        expect(bodySearch.statusCode).toBe(200);
        expect(bodySearch.payload.map(item => item.file_name)).toEqual(['body-cross-turn']);
        expect(bodySearch.payload[0].match_message).toContain('horizon');

        fs.writeFileSync(path.join(directories.characters, 'Alice.png'), Buffer.from('stub'));
        const cappedSearch = await invokeHandler(handler, {
            body: { all: true, query: '', max: 1 },
            user: { directories },
        });
        expect(cappedSearch.statusCode).toBe(200);
        expect(cappedSearch.payload).toHaveLength(1);
    });

    test('keyboard.js coalesces mutations per frame, deduplicates scroll-reset listeners, and skips #chat container class churn', async () => {
        let observerCallback = null;
        let observeOptions = null;
        /** @type {Array<() => void>} */
        const rafQueue = [];

        const prevGlobals = {
            CSS: global.CSS,
            Node: global.Node,
            Element: global.Element,
            HTMLElement: global.HTMLElement,
            MutationObserver: global.MutationObserver,
            document: global.document,
            requestAnimationFrame: global.requestAnimationFrame,
        };

        const body = new MockElement('body');
        const docListeners = new Map();
        const mockDocument = {
            body,
            activeElement: null,
            querySelectorAll: (sel) => body.querySelectorAll(sel),
            addEventListener: (type, fn) => {
                docListeners.set(type, fn);
            },
        };

        global.CSS = /** @type {any} */ ({ supports: () => true });
        global.Node = /** @type {any} */ ({ ELEMENT_NODE: 1 });
        global.Element = /** @type {any} */ (MockElement);
        global.HTMLElement = /** @type {any} */ (MockElement);
        global.MutationObserver = /** @type {any} */ (class {
            constructor(cb) {
                observerCallback = cb;
            }
            observe(_target, opts) {
                observeOptions = opts;
            }
        });
        global.document = /** @type {any} */ (mockDocument);
        global.requestAnimationFrame = (cb) => {
            rafQueue.push(/** @type {any} */ (cb));
            return rafQueue.length;
        };

        try {
            const scrollContainer = body.appendChild(new MockElement('div', ['scroll-reset-container']));
            const menuBtn = scrollContainer.appendChild(new MockElement('div', ['menu_button']));
            const chatRoot = body.appendChild(new MockElement('div', [], 'chat'));
            const mesRow = chatRoot.appendChild(new MockElement('div', ['mes']));
            const mesButtons = mesRow.appendChild(new MockElement('div', ['mes_buttons']));
            const mesBtn = mesButtons.appendChild(new MockElement('div', ['mes_button']));

            const keyboardModule = await import('../public/scripts/keyboard.js');
            keyboardModule.initKeyboard();

            expect(observeOptions).toMatchObject({
                childList: true,
                subtree: true,
                attributes: true,
                attributeOldValue: true,
                attributeFilter: ['class'],
            });
            expect(menuBtn.attributes.get('tabindex')).toBe('0');
            expect(mesBtn.attributes.get('tabindex')).toBe('0');
            expect(scrollContainer.listeners.get('focusout')?.length).toBe(1);
            // Init performs 1 combined interactable query + 1 scroll-reset query (not 29 separate queries).
            expect(body.querySelectorAllCalls).toBe(2);

            // Repeated scan of scroll-reset container must NOT attach duplicate focusout listeners.
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: scrollContainer, oldValue: 'scroll-reset-container' },
                { type: 'childList', addedNodes: [menuBtn] },
            ]);
            expect(rafQueue.length).toBe(1);
            const flushFirst = rafQueue.shift();
            flushFirst();
            expect(scrollContainer.listeners.get('focusout')?.length).toBe(1);
            // menuBtn is a descendant of scrollContainer, so ancestor collapsing skips scanning menuBtn directly.
            expect(menuBtn.querySelectorAllCalls).toBe(0);

            // Irrelevant #chat container class churn (e.g. last_mes / streaming) must skip scheduling.
            mesRow.classList.add('last_mes', 'streaming');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: mesRow, oldValue: 'mes' },
            ]);
            expect(rafQueue.length).toBe(0);

            // Ancestor-dependent selector (.mes_buttons .mes_button): child inserted before parent gains .mes_buttons.
            const lateMesButtons = mesRow.appendChild(new MockElement('div', []));
            const lateMesBtn = lateMesButtons.appendChild(new MockElement('div', ['mes_button']));
            observerCallback([
                { type: 'childList', addedNodes: [lateMesButtons] },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(lateMesBtn.hasAttribute('tabindex')).toBe(false);

            lateMesButtons.classList.add('mes_buttons');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: lateMesButtons, oldValue: '' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(lateMesBtn.attributes.get('tabindex')).toBe('0');
            expect(lateMesBtn.classList.contains('interactable')).toBe(true);

            // .extraMesButtons>div:not(.mes_button) ancestor class addition and child .mes_button removal.
            const extraWrap = mesRow.appendChild(new MockElement('div', []));
            const extraAction = extraWrap.appendChild(new MockElement('div', ['mes_button']));
            observerCallback([
                { type: 'childList', addedNodes: [extraWrap] },
            ]);
            rafQueue.shift()();
            expect(extraAction.hasAttribute('tabindex')).toBe(false);

            extraWrap.classList.add('extraMesButtons');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: extraWrap, oldValue: '' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(extraAction.hasAttribute('tabindex')).toBe(false);

            extraAction.classList.remove('mes_button');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: extraAction, oldValue: 'mes_button' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(extraAction.attributes.get('tabindex')).toBe('0');

            // Dynamic registerInteractableType refreshes the #chat relevant class index.
            keyboardModule.registerInteractableType('.custom_box .custom_btn');
            const customBox = mesRow.appendChild(new MockElement('div', []));
            const customBtn = customBox.appendChild(new MockElement('div', ['custom_btn']));
            observerCallback([
                { type: 'childList', addedNodes: [customBox] },
            ]);
            rafQueue.shift()();
            expect(customBtn.hasAttribute('tabindex')).toBe(false);

            customBox.classList.add('custom_box');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: customBox, oldValue: '' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(customBtn.attributes.get('tabindex')).toBe('0');

            // Ancestor disabled toggle inside #chat MUST schedule and update descendant .mes_button tabindex.
            mesButtons.classList.add('disabled');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: mesButtons, oldValue: 'mes_buttons' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(mesBtn.hasAttribute('tabindex')).toBe(false);

            mesButtons.classList.remove('disabled');
            observerCallback([
                { type: 'attributes', attributeName: 'class', target: mesButtons, oldValue: 'mes_buttons disabled' },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(mesBtn.attributes.get('tabindex')).toBe('0');

            // Mutation storm (> 40 added nodes directly under body) collapses into a single document.body pass.
            body.querySelectorAllCalls = 0;
            const stormNodes = Array.from({ length: 45 }, () => {
                const card = body.appendChild(new MockElement('div', ['character_select']));
                return card;
            });
            observerCallback([
                { type: 'childList', addedNodes: stormNodes },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(body.querySelectorAllCalls).toBe(2);
            expect(stormNodes.every(card => card.attributes.get('tabindex') === '0' && card.querySelectorAllCalls === 0)).toBe(true);

            // Streaming burst (> 40 sibling nodes inside .mes_text) scans ONLY .mes_text (LCA), NOT document.body!
            body.querySelectorAllCalls = 0;
            const mesText = mesRow.appendChild(new MockElement('div', ['mes_text']));
            const streamParagraphs = Array.from({ length: 48 }, () => {
                const p = mesText.appendChild(new MockElement('p', []));
                p.appendChild(new MockElement('div', ['menu_button']));
                return p;
            });
            observerCallback([
                { type: 'childList', addedNodes: streamParagraphs },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(body.querySelectorAllCalls).toBe(0);
            expect(mesText.querySelectorAllCalls).toBe(2);
            expect(streamParagraphs.every(p => p.children[0].attributes.get('tabindex') === '0')).toBe(true);

            // Background-tab queue overflow (> 512 queued nodes while rAF is paused) caps memory and flushes once via body.
            body.querySelectorAllCalls = 0;
            const overflowNodes = Array.from({ length: 530 }, () => {
                const detached = new MockElement('div', ['menu_button']);
                detached.isConnected = false;
                return detached;
            });
            const survivingBtn = body.appendChild(new MockElement('div', ['menu_button']));
            observerCallback([
                { type: 'childList', addedNodes: [...overflowNodes, survivingBtn] },
            ]);
            expect(rafQueue.length).toBe(1);
            rafQueue.shift()();
            expect(body.querySelectorAllCalls).toBe(2);
            expect(survivingBtn.attributes.get('tabindex')).toBe('0');
        } finally {
            global.CSS = prevGlobals.CSS;
            global.Node = prevGlobals.Node;
            global.Element = prevGlobals.Element;
            global.HTMLElement = prevGlobals.HTMLElement;
            global.MutationObserver = prevGlobals.MutationObserver;
            global.document = prevGlobals.document;
            global.requestAnimationFrame = prevGlobals.requestAnimationFrame;
        }
    });

    test('characters.js preserves root name and tags on legacy V2 cards where data.name and data.tags are undefined', async () => {
        const avatarName = 'LegacyRootCard.png';
        fs.writeFileSync(path.join(directories.characters, avatarName), 'placeholder-png-bytes');

        const legacyV2Payload = JSON.stringify({
            name: 'LegacyRootAlice',
            tags: ['legacy-tag'],
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                description: 'V2 data without data.name',
                first_mes: 'Greetings!',
                extensions: {
                    fav: true,
                },
            },
        });

        jest.spyOn(charactersModule.diskCache, 'instance').mockResolvedValue(/** @type {any} */ ({
            getItem: jest.fn().mockResolvedValue(legacyV2Payload),
            setItem: jest.fn().mockResolvedValue(undefined),
        }));

        const handler = getFinalRouteHandler(charactersModule.router, 'post', '/get');
        const result = await invokeHandler(handler, {
            body: { avatar_url: avatarName },
            user: { directories },
        });
        expect(result.statusCode).toBe(200);
        expect(result.payload.name).toBe('LegacyRootAlice');
        expect(result.payload.tags).toEqual(['legacy-tag']);
        expect(result.payload.description).toBe('V2 data without data.name');
    });

    test('saveChatConditional aborts cross-chat drift during lock wait, tolerates same-avatar this_chid reindexing, and propagates boolean save status', async () => {
        const { state, fns } = await createChatSaveVmHarness();
        const { saveChat, saveChatConditional } = fns;

        // 1. Happy path returns true and saves Alice's 'main' chat.
        expect(await saveChatConditional()).toBe(true);
        expect(state.fetchRequests).toHaveLength(1);
        expect(state.fetchRequests[0].body.avatar_url).toBe('Alice.png');
        expect(state.tokenCacheSaved).toBe(1);

        // 2. Same character ('Alice.png', 'main') reindexed by getCharacters() ('1' string -> 0 number after deleting Zoe.png) MUST NOT false-abort!
        state.isChatSaving = true;
        state.waitHook = async () => {
            state.characters.shift(); // Removes Zoe.png; Alice.png moves from index 1 to 0
            state.this_chid = 0; // Numeric index instead of string '1'
            state.isChatSaving = false;
        };
        expect(await saveChatConditional()).toBe(true);
        expect(state.fetchRequests).toHaveLength(2);
        expect(state.fetchRequests[1].body.avatar_url).toBe('Alice.png');
        expect(state.fetchRequests[1].body.file_name).toBe('main');
        expect(state.tokenCacheSaved).toBe(2);
        state.waitHook = null;

        // 3. HTTP 500 returns false and skips saveTokenCache / saveItemizedPrompts.
        state.nextFetchOk = false;
        expect(await saveChatConditional()).toBe(false);
        expect(state.fetchRequests).toHaveLength(3);
        expect(state.tokenCacheSaved).toBe(2);

        // 4. Same-filename ('main') switch from Alice.png to Bob.png during lock wait aborts without calling fetch!
        state.nextFetchOk = true;
        state.isChatSaving = true;
        state.waitHook = async () => {
            // Simulate in-flight save finishing while user switched to Bob ('main' chat on both!)
            state.this_chid = 1;
            state.name2 = 'Bob';
            state.chat = [{ mes: 'Bob untouched floor' }];
            state.isChatSaving = false;
        };
        expect(await saveChatConditional()).toBe(false);
        // No save request was sent for Bob!
        expect(state.fetchRequests).toHaveLength(3);
        state.waitHook = null;

        // 5. Force-overwrite (OVERWRITE) after switching active character A -> B (and even into a group!) preserves bound target A & snapshot!
        state.this_chid = 0; // Alice.png
        state.selected_group = null;
        state.name2 = 'Alice';
        state.chat = [{ mes: 'Alice original floor before conflict' }];
        state.chat_metadata = { integrity: 'alice-integrity-1' };
        const overwriteRequests = [];
        const scriptedResponses = [
            () => {
                // While the first request is in flight, active chat switches to Bob (or even a group)!
                state.this_chid = 1; // Bob.png
                state.name2 = 'Bob';
                state.selected_group = 'group-switched-mid-popup';
                state.chat = [{ mes: 'Bob floor that must never overwrite or receive Alice snapshot' }];
                state.chat_metadata = { integrity: 'bob-integrity-999' };
                return {
                    ok: false,
                    status: 400,
                    statusText: 'Bad Request',
                    json: async () => ({ error: 'integrity' }),
                };
            },
            () => ({ ok: true, status: 200, json: async () => ({ result: 'ok' }) }),
        ];
        state.customFetchHandler = async (url, init) => {
            const parsed = JSON.parse(init.body);
            overwriteRequests.push({ url, body: parsed });
            const nextStep = scriptedResponses.shift();
            return nextStep();
        };
        state.popupHandler = async () => 'OVERWRITE';

        // R2 (#6330): When the active chat switches during an unbound saveChat() OVERWRITE popup,
        // the retry MUST abort and reload rather than silently overwriting across a chat switch.
        const reloadsBefore = state.reloads;
        expect(await saveChat()).toBe(false);
        expect(overwriteRequests).toHaveLength(1);
        expect(overwriteRequests[0].body.force).toBe(false);
        expect(state.reloads).toBe(reloadsBefore + 1);

        // Conversely, an explicitly target-bound snapshot save (e.g. createBranch / createNewBookmark)
        // still completes safely against its bound targetCharacter and snapshot even if globals drift.
        overwriteRequests.length = 0;
        const boundCharacter = { avatar: 'Alice.png', chat: 'main', name: 'Alice' };
        const boundResponses = [
            () => {
                state.this_chid = 1;
                state.name2 = 'Bob';
                state.selected_group = 'group-switched-mid-popup';
                state.chat = [{ mes: 'Bob floor that must never overwrite or receive Alice snapshot' }];
                state.chat_metadata = { integrity: 'bob-integrity-999' };
                return {
                    ok: false,
                    status: 400,
                    statusText: 'Bad Request',
                    json: async () => ({ error: 'integrity' }),
                };
            },
            () => ({ ok: true, status: 200, json: async () => ({ result: 'ok' }) }),
        ];
        state.customFetchHandler = async (url, init) => {
            const parsed = JSON.parse(init.body);
            overwriteRequests.push({ url, body: parsed });
            return boundResponses.shift()();
        };
        expect(await saveChat({
            chatName: 'main',
            targetCharacter: boundCharacter,
            baseMetadata: { integrity: 'alice-integrity-1' },
            chatData: [{ mes: 'Alice original floor before conflict' }],
        })).toBe(true);
        expect(overwriteRequests).toHaveLength(2);
        expect(overwriteRequests[0].body.force).toBe(false);
        expect(overwriteRequests[1].body.force).toBe(true);
        expect(overwriteRequests[1].body.avatar_url).toBe('Alice.png');
        expect(overwriteRequests[1].body.ch_name).toBe('Alice');
        expect(overwriteRequests[1].body.file_name).toBe('main');
        expect(overwriteRequests[1].body.chat).toEqual([
            {
                chat_metadata: { integrity: 'alice-integrity-1' },
                user_name: 'unused',
                character_name: 'unused',
            },
            { mes: 'Alice original floor before conflict' },
        ]);
    });

    test('native branchChat / createBranch and group save retries keep original bound target, snapshot, and save lock across mid-flight switches and OVERWRITE', async () => {
        const { state, fns } = await createBranchAndGroupVmHarness();
        const { branchChat, selectCharacterById, saveGroupChat, saveGroupBookmarkChat } = fns;

        // A. Exact Reviewer P1 #1 reproduction:
        // Start Alice's branch save; while save request is in flight:
        // 1) Native UI selectCharacterById(1) is blocked by isChatSaving lock!
        // 2) Even if external code force-switches this_chid/chat/metadata to Bob before OVERWRITE confirmation,
        //    OVERWRITE still writes Alice's snapshot into Alice.png (never Bob.png), and branchChat does NOT hijack Bob's open chat!
        state.onInitialConflictSave = async () => {
            state.lockObservedDuringInitialFetch = state.isChatSaving;
            await selectCharacterById(1);
            state.chidAfterBlockedUiSwitch = state.this_chid;

            // Force-simulate character switch to Bob while awaiting integrity conflict + OVERWRITE:
            state.this_chid = 1;
            state.name2 = 'Bob';
            state.chat = [{ mes: 'Bob active chat floor' }];
            state.chat_metadata = { integrity: 'bob-meta', note: 'from-bob' };
        };

        const createdBranchName = await branchChat(0);
        expect(createdBranchName).toBe('Alice - Main - Branch #1');
        expect(state.lockObservedDuringInitialFetch).toBe(true);
        expect(state.chidAfterBlockedUiSwitch).toBe(0); // Native switch blocked by shared save lock!
        expect(state.infoToasts.length).toBeGreaterThan(0);

        const chatSaveCalls = state.requests.filter(r => r.url === '/api/chats/save');
        expect(chatSaveCalls).toHaveLength(2);
        for (const call of chatSaveCalls) {
            expect(call.lockHeldDuringFetch).toBe(true);
            expect(call.body.avatar_url).toBe('Alice.png');
            expect(call.body.ch_name).toBe('Alice');
            expect(call.body.file_name).toBe('Alice - Main - Branch #1');
            expect(call.body.chat[0].chat_metadata).toEqual({
                integrity: 'branch-uuid-1',
                note: 'from-alice',
                main_chat: 'Alice - Main',
            });
            expect(call.body.chat.slice(1)).toEqual([{ mes: 'Alice branch floor 0', extra: {} }]);
        }
        expect(chatSaveCalls[0].body.force).toBe(false);
        expect(chatSaveCalls[1].body.force).toBe(true);
        expect(state.aliceOriginalMessage.extra.branches).toEqual(['Alice - Main - Branch #1']);
        // Because active chat drifted to Bob, branchChat must NOT overwrite itemizedPrompts or call openCharacterChat on Bob!
        expect(state.itemizedSaved).toEqual([]);
        expect(state.openedCharacterChats).toEqual([]);
        expect(state.isChatSaving).toBe(false);

        // B. R2 (#6330): If the active group chat switches mid-flight before OVERWRITE confirmation,
        //    normal saveGroupChat aborts (no second overwrite request), while saveGroupBookmarkChat
        //    still binds its snapshot across OVERWRITE and appends to group.chats once on success!
        state.requests = [];
        state.selected_group = 'grp-1';
        state.groups[0].chat_id = 'group-chat-a';
        state.chat = [{ mes: 'Group A original floor' }];
        state.chat_metadata = { integrity: 'grp-meta-a' };
        state.onInitialConflictSave = async () => {
            // Mutate group chat_id, chat contents, and chat_metadata mid-flight before OVERWRITE!
            state.groups[0].chat_id = 'group-chat-b';
            state.chat = [{ mes: 'Group B mutated floor' }];
            state.chat_metadata = { integrity: 'grp-meta-b' };
        };

        expect(await saveGroupChat('grp-1', true)).toBe(false);
        expect(state.requests).toHaveLength(1);
        expect(state.requests[0].body.force).toBe(false);
        expect(state.requests[0].body.id).toBe('group-chat-a');

        // Also verify saveGroupBookmarkChat binds snapshot across OVERWRITE and appends to group.chats once on success!
        state.requests = [];
        state.groups[0].chats = ['group-chat-a'];
        state.chat = [{ mes: 'Group branch floor 0' }];
        state.chat_metadata = { integrity: 'grp-branch-base' };
        expect(await saveGroupBookmarkChat('grp-1', 'group-chat-a - Branch #1', { main_chat: 'group-chat-a' }, 0)).toBe(true);
        expect(state.requests).toHaveLength(2);
        expect(state.requests[1].body.force).toBe(true);
        expect(state.requests[1].body.id).toBe('group-chat-a - Branch #1');
        expect(state.requests[1].body.chat[1]).toEqual({ mes: 'Group branch floor 0' });
        expect(state.groups[0].chats).toEqual(['group-chat-a', 'group-chat-a - Branch #1']);
    });

    test('createBranch and createNewBookmark wait up to extended timeout, warn on lock exhaustion, skip orphan prompts on failed save, and keep bound checkpoint targets across switches', async () => {
        const { state, fns } = await createBranchAndGroupVmHarness();
        const { createBranch, createNewBookmark, saveChatConditional } = fns;

        expect(state.realDebounceTimeout.relaxed).toBe(1000);
        expect(state.realDebounceTimeout.extended).toBe(5000);

        // 1. Lock held longer than DEFAULT_SAVE_EDIT_TIMEOUT (50ms) but shorter than debounce_timeout.extended (300ms):
        //    Auto-save saveChatConditional() times out at 50ms, whereas user-initiated createBranch() waits out the 110ms
        //    in-flight save and still writes against the originally bound Alice target even after active session drifts to Bob.
        state.saveMode = 'ok';
        state.defaultSaveEditTimeout = 50;
        state.debounce_timeout = { ...state.realDebounceTimeout, extended: 300 };
        state.isChatSaving = true;
        const slowSaveReleaseTimer = setTimeout(() => {
            state.this_chid = 1;
            state.name2 = 'Bob';
            state.chat = [{ mes: 'Bob floor during slow auto-save', extra: {} }];
            state.chat_metadata = { integrity: 'bob-meta-slow' };
            state.isChatSaving = false;
        }, 110);

        const [autoSaveOutcome, delayedBranchName] = await Promise.all([
            saveChatConditional(),
            createBranch(0),
        ]);
        clearTimeout(slowSaveReleaseTimer);

        expect(autoSaveOutcome).toBe(false);
        expect(delayedBranchName).toBe('Alice - Main - Branch #1');
        expect(state.warningToasts).toHaveLength(0);
        const delayedBranchSaves = state.requests.filter(r => r.url === '/api/chats/save');
        expect(delayedBranchSaves).toHaveLength(1);
        expect(delayedBranchSaves[0].body.avatar_url).toBe('Alice.png');
        expect(delayedBranchSaves[0].body.ch_name).toBe('Alice');
        expect(delayedBranchSaves[0].body.file_name).toBe('Alice - Main - Branch #1');
        expect(delayedBranchSaves[0].body.chat.slice(1)).toEqual([{ mes: 'Alice branch floor 0', extra: {} }]);
        expect(state.isChatSaving).toBe(false);

        // 2. Lock held past debounce_timeout.extended (e.g. unresolved OVERWRITE dialog holding isChatSaving):
        //    Both createBranch and createNewBookmark abort without sending HTTP saves, surface warning toasts,
        //    write zero orphan itemized prompts, and leave the active holder's isChatSaving = true untouched.
        state.requests = [];
        state.warningToasts = [];
        state.itemizedSaved = [];
        state.this_chid = 0;
        state.name2 = 'Alice';
        const lockedFloor = { mes: 'Alice locked floor', extra: {} };
        state.chat = [lockedFloor];
        state.chat_metadata = { integrity: 'alice-locked-meta' };
        state.debounce_timeout = { ...state.realDebounceTimeout, extended: 70 };
        state.isChatSaving = true;

        const timedOutBranch = await createBranch(0);
        expect(timedOutBranch).toBeUndefined();
        expect(state.isChatSaving).toBe(true);
        expect(state.warningToasts).toEqual([
            { msg: 'Please wait until the chat is saved before creating a branch.', title: 'Branch creation failed' },
        ]);
        expect(lockedFloor.extra).toEqual({});

        state.warningToasts = [];
        const timedOutCheckpoint = await createNewBookmark(0, { forceName: 'Locked CP' });
        expect(timedOutCheckpoint).toBeNull();
        expect(state.isChatSaving).toBe(true);
        expect(state.warningToasts).toEqual([
            { msg: 'Please wait until the chat is saved before creating a checkpoint.', title: 'Create Checkpoint' },
        ]);
        expect(state.requests.filter(r => r.url === '/api/chats/save')).toHaveLength(0);
        expect(state.itemizedSaved).toEqual([]);
        expect(lockedFloor.extra.bookmark_link).toBeUndefined();

        // 3. Failed checkpoint save (HTTP 500): must NOT leave orphan saveItemizedPrompts or bookmark_link.
        state.isChatSaving = false;
        state.debounce_timeout = { ...state.realDebounceTimeout };
        state.requests = [];
        state.warningToasts = [];
        state.itemizedSaved = [];
        state.saveMode = 'http500';
        const failedCpFloor = { mes: 'Alice checkpoint floor before 500', extra: null };
        state.chat = [failedCpFloor];

        const failedCheckpoint = await createNewBookmark(0, { forceName: 'Failed CP' });
        expect(failedCheckpoint).toBeNull();
        expect(state.requests.filter(r => r.url === '/api/chats/save')).toHaveLength(1);
        expect(state.itemizedSaved).toEqual([]);
        expect(failedCpFloor.extra).toBeNull();
        expect(state.domBookmarkUpdates).toEqual([]);

        // 4. Checkpoint mid-flight switch A -> B + OVERWRITE confirmation:
        //    Writes Alice's snapshot into Alice.png across OVERWRITE, sets bookmark_link on Alice's floor only,
        //    and skips DOM mutation / itemizedPrompts / saveChatConditional on Bob's active session.
        state.requests = [];
        state.itemizedSaved = [];
        state.domBookmarkUpdates = [];
        state.saveMode = 'conflict';
        state.popupResult = 'OVERWRITE';
        const aliceCpFloor = { mes: 'Alice checkpoint floor 0', extra: {} };
        const bobActiveFloor = { mes: 'Bob untouched floor 0', extra: {} };
        state.this_chid = 0;
        state.name2 = 'Alice';
        state.chat = [aliceCpFloor];
        state.chat_metadata = { integrity: 'alice-cp-meta', tag: 'alice-only' };
        state.onInitialConflictSave = async () => {
            state.this_chid = 1;
            state.name2 = 'Bob';
            state.chat = [bobActiveFloor];
            state.chat_metadata = { integrity: 'bob-cp-meta', tag: 'bob-only' };
        };

        const switchedCheckpointName = await createNewBookmark(0);
        expect(switchedCheckpointName).toBe('Alice - Main - Checkpoint #1');
        const cpConflictSaves = state.requests.filter(r => r.url === '/api/chats/save');
        expect(cpConflictSaves).toHaveLength(2);
        expect(cpConflictSaves[0].body.force).toBe(false);
        expect(cpConflictSaves[1].body.force).toBe(true);
        for (const call of cpConflictSaves) {
            expect(call.lockHeldDuringFetch).toBe(true);
            expect(call.body.avatar_url).toBe('Alice.png');
            expect(call.body.ch_name).toBe('Alice');
            expect(call.body.file_name).toBe('Alice - Main - Checkpoint #1');
            expect(call.body.chat[0].chat_metadata).toEqual({
                integrity: 'branch-uuid-1',
                tag: 'alice-only',
                main_chat: 'Alice - Main',
            });
            expect(call.body.chat.slice(1)).toEqual([{ mes: 'Alice checkpoint floor 0', extra: {} }]);
        }
        expect(aliceCpFloor.extra.bookmark_link).toBe('Alice - Main - Checkpoint #1');
        expect(bobActiveFloor.extra).toEqual({});
        expect(state.domBookmarkUpdates).toEqual([]);
        expect(state.itemizedSaved).toEqual([]);
        expect(state.isChatSaving).toBe(false);

        // 5. Checkpoint happy path when origin session stays active:
        //    Updates DOM flag, saves itemized prompts for both checkpoint and parent chat, and saves parent chat.
        state.requests = [];
        state.itemizedSaved = [];
        state.domBookmarkUpdates = [];
        state.onInitialConflictSave = null;
        state.saveMode = 'ok';
        const aliceActiveCpFloor = { mes: 'Alice active checkpoint floor', extra: {} };
        state.this_chid = 0;
        state.name2 = 'Alice';
        state.chat = [aliceActiveCpFloor];
        state.chat_metadata = { integrity: 'alice-active-meta' };

        const activeCheckpointName = await createNewBookmark(0, { forceName: 'Alice - Manual CP' });
        expect(activeCheckpointName).toBe('Alice - Manual CP');
        const activeCpSaves = state.requests.filter(r => r.url === '/api/chats/save');
        expect(activeCpSaves).toHaveLength(2);
        expect(activeCpSaves[0].body.file_name).toBe('Alice - Manual CP');
        expect(activeCpSaves[1].body.file_name).toBe('Alice - Main');
        expect(state.domBookmarkUpdates).toEqual([
            { selector: '.mes[mesid="0"]', key: 'bookmark_link', val: 'Alice - Manual CP' },
        ]);
        expect(state.itemizedSaved).toEqual(['Alice - Manual CP', 'Alice - Main']);
    });

    test('world-info.js dry-run guards suppress global scan events and preserve externalActivations', () => {
        const wiPath = fileURLToPath(new URL('../public/scripts/world-info.js', import.meta.url));
        const wiSource = fs.readFileSync(wiPath, 'utf8');

        expect(wiSource).toContain('export async function getSortedEntries({ isDryRun = false } = {})');
        expect(wiSource).toMatch(/if\s*\(!isDryRun\)\s*\{\s*await eventSource\.emit\(event_types\.WORLDINFO_ENTRIES_LOADED/);
        expect(wiSource).toContain('const sortedEntries = await getSortedEntries({ isDryRun });');
        expect(wiSource).toMatch(/if\s*\(!isDryRun\)\s*\{\s*await eventSource\.emit\(event_types\.WORLDINFO_SCAN_DONE/);
        expect(wiSource).toMatch(/if\s*\(!isDryRun\)\s*\{\s*buffer\.resetExternalEffects\(\);\s*\}/);
        expect(wiSource).toContain('allActivatedEntries: activatedWorldInfo.allActivatedEntries ?? new Set(),');
    });

    test('getWorldInfoPrompt dry-run emits zero events and returns an isolated allActivatedEntries Set with macro-expanded non-overflowed entries', async () => {
        const wiPath = fileURLToPath(new URL('../public/scripts/world-info.js', import.meta.url));
        const wiSource = fs.readFileSync(wiPath, 'utf8');
        const getWorldInfoPromptCode = extractJsFunction(wiSource, 'export async function getWorldInfoPrompt(');
        const getSortedEntriesCode = extractJsFunction(wiSource, 'export async function getSortedEntries(');
        const checkWorldInfoCode = extractJsFunction(wiSource, 'export async function checkWorldInfo(');

        const state = {
            emitted: [],
            resetExternalCalls: 0,
            globalLore: [],
        };

        const vmModule = await import('node:vm');
        const context = vmModule.createContext({
            console: { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} },
            Array,
            Object,
            Set,
            Map,
            Math,
            Number,
            Boolean,
            String,
            JSON,
            Promise,
            structuredClone,
            getContext: () => ({ extensionPrompts: {}, tagMap: {} }),
            getExtensionPromptByName: async () => '',
            WorldInfoBuffer: class {
                constructor(chat) {
                    this.chatText = chat.join('\n');
                }
                addInject() {}
                addRecurse(text) {
                    this.chatText += `\n${text}`;
                }
                hasRecurse() { return false; }
                getDepth() { return 1; }
                advanceScan() {}
                getExternallyActivated() { return null; }
                get() { return this.chatText; }
                matchKeys(haystack, key) {
                    return haystack.toLowerCase().includes(key.toLowerCase());
                }
                resetExternalEffects() {
                    state.resetExternalCalls += 1;
                }
            },
            WorldInfoTimedEffects: class {
                checkTimedEffects() {}
                isEffectActive() { return false; }
                setTimedEffects() {}
                cleanUp() {}
            },
            defaultGlobalScanData: { trigger: 'normal' },
            scan_state: { NONE: 0, INITIAL: 1, RECURSION: 2, MIN_ACTIVATIONS: 3 },
            world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
            world_info_insertion_strategy: { evenly: 0, character_first: 1, global_first: 2 },
            world_info_logic: { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 },
            wi_anchor_position: { before: 0, after: 1 },
            extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            regex_placement: { WORLD_INFO: 5 },
            DEFAULT_DEPTH: 4,
            NOTE_MODULE_NAME: '2_floating_prompt',
            chat_metadata: {},
            metadata_keys: { position: 'note_position', depth: 'note_depth', role: 'note_role' },
            extension_settings: { note: { allowWIScan: false } },
            shouldWIAddPrompt: false,
            world_info_budget: 25,
            world_info_budget_cap: 0,
            world_info_max_recursion_steps: 0,
            world_info_overflow_alert: false,
            world_info_recursive: false,
            world_info_min_activations: 0,
            world_info_min_activations_depth_max: 0,
            world_info_character_strategy: 0,
            event_types: {
                WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
                WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
                WORLD_INFO_ACTIVATED: 'world_info_activated',
            },
            eventSource: {
                emit: async (event, payload) => {
                    state.emitted.push({ event, payload });
                },
            },
            toastr: { warning: () => {} },
            sortFn: (a, b) => (b.order ?? 100) - (a.order ?? 100),
            filterByInclusionGroups: () => {},
            getTokenCountAsync: async (text) => String(text ?? '').trim().length,
            substituteParams: (text) => String(text ?? '').replace(/\{\{user\}\}/g, 'Hero'),
            getRegexedString: (text) => text,
            getGlobalLore: async () => state.globalLore,
            getCharacterLore: async () => [],
            getChatLore: async () => [],
            getPersonaLore: async () => [],
            parseDecorators: (content) => {
                if (content.startsWith('@@activate\n')) {
                    return [['@@activate'], content.slice('@@activate\n'.length)];
                }
                return [[], content];
            },
            getStringHash: (str) => str.length,
            addMissingWorldInfoFields: (entries) => entries,
            evaluateCharacterFilter: () => ({ pass: true }),
        });

        vmModule.runInContext(
            `${getSortedEntriesCode}\n${checkWorldInfoCode}\n${getWorldInfoPromptCode}\nglobalThis.getWorldInfoPrompt = getWorldInfoPrompt;`,
            context,
        );

        state.globalLore = [
            {
                world: 'LoreBook',
                uid: 1,
                key: ['dragon'],
                content: '@@activate\nHello {{user}}',
                position: 0,
                order: 20,
                constant: false,
                ignoreBudget: false,
            },
            {
                world: 'LoreBook',
                uid: 2,
                key: ['dragon'],
                content: 'OVERFLOW_ENTRY_CONTENT_EXCEEDING_TOKEN_BUDGET_LIMIT_1234567890',
                position: 0,
                order: 10,
                constant: false,
                ignoreBudget: false,
            },
        ];

        // maxContext=100, world_info_budget=25% => budget=25 chars; uid=1 ('Hello Hero', 10 chars) fits, uid=2 overflows
        const dry1 = await context.getWorldInfoPrompt(['User: dragon'], 100, true, { trigger: 'normal' });
        expect(state.emitted).toEqual([]);
        expect(state.resetExternalCalls).toBe(0);
        expect(dry1.allActivatedEntries).toBeInstanceOf(Set);
        const dry1Entries = [...dry1.allActivatedEntries];
        expect(dry1Entries).toHaveLength(1);
        expect(dry1Entries[0].uid).toBe(1);
        expect(dry1Entries[0].content).toBe('Hello Hero');
        expect(dry1.worldInfoBefore).toBe('Hello Hero');

        // Independent Set per call: mutating dry1 does not affect dry2
        const dry2 = await context.getWorldInfoPrompt(['User: dragon'], 100, true, { trigger: 'normal' });
        expect(dry2.allActivatedEntries).not.toBe(dry1.allActivatedEntries);
        dry1.allActivatedEntries.clear();
        expect(dry2.allActivatedEntries.size).toBe(1);
        expect(state.emitted).toEqual([]);

        // Non-dry-run preserves event emission, external effect reset, and still returns allActivatedEntries
        const live = await context.getWorldInfoPrompt(['User: dragon'], 100, false, { trigger: 'normal' });
        expect(state.emitted.map(item => item.event)).toEqual([
            'worldinfo_entries_loaded',
            'worldinfo_scan_done',
            'world_info_activated',
        ]);
        expect(state.resetExternalCalls).toBe(1);
        expect(live.allActivatedEntries).toBeInstanceOf(Set);
        expect([...live.allActivatedEntries].map(e => e.uid)).toEqual([1]);

        // Empty world info still returns an empty Set and empty v1 promptEntrySources with zero events on dry-run
        state.emitted = [];
        state.globalLore = [];
        const emptyDry = await context.getWorldInfoPrompt(['User: hi'], 100, true, { trigger: 'normal' });
        expect(state.emitted).toEqual([]);
        expect(emptyDry.allActivatedEntries).toBeInstanceOf(Set);
        expect(emptyDry.allActivatedEntries.size).toBe(0);
        expect(emptyDry.promptEntrySources).toEqual({
            version: 1,
            before: [],
            after: [],
            anBefore: [],
            anAfter: [],
            examples: [],
            depth: [],
            outlets: {},
        });
    });

    test('getWorldInfoPrompt promptEntrySources covers all 7 slots with exact order, identity separation, regex-once macro semantics, and zero dry-run events', async () => {
        const wiPath = fileURLToPath(new URL('../public/scripts/world-info.js', import.meta.url));
        const wiSource = fs.readFileSync(wiPath, 'utf8');
        const getWorldInfoPromptCode = extractJsFunction(wiSource, 'export async function getWorldInfoPrompt(');
        const getSortedEntriesCode = extractJsFunction(wiSource, 'export async function getSortedEntries(');
        const checkWorldInfoCode = extractJsFunction(wiSource, 'export async function checkWorldInfo(');

        const state = {
            emitted: [],
            resetExternalCalls: 0,
            globalLore: [],
            regexCounterMacroCalls: 0,
        };

        const vmModule = await import('node:vm');
        const context = vmModule.createContext({
            console: { debug: () => {}, log: () => {}, warn: () => {}, error: () => {} },
            Array,
            Object,
            Set,
            Map,
            Math,
            Number,
            Boolean,
            String,
            JSON,
            Promise,
            structuredClone,
            getContext: () => ({ extensionPrompts: {}, tagMap: {} }),
            getExtensionPromptByName: async () => '',
            WorldInfoBuffer: class {
                constructor(chat) {
                    this.chatText = chat.join('\n');
                }
                addInject() {}
                addRecurse(text) {
                    this.chatText += `\n${text}`;
                }
                hasRecurse() { return false; }
                getDepth() { return 1; }
                advanceScan() {}
                getExternallyActivated() { return null; }
                get() { return this.chatText; }
                matchKeys(haystack, key) {
                    return haystack.toLowerCase().includes(key.toLowerCase());
                }
                resetExternalEffects() {
                    state.resetExternalCalls += 1;
                }
            },
            WorldInfoTimedEffects: class {
                checkTimedEffects() {}
                isEffectActive() { return false; }
                setTimedEffects() {}
                cleanUp() {}
            },
            defaultGlobalScanData: { trigger: 'normal' },
            scan_state: { NONE: 0, INITIAL: 1, RECURSION: 2, MIN_ACTIVATIONS: 3 },
            world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
            world_info_insertion_strategy: { evenly: 0, character_first: 1, global_first: 2 },
            world_info_logic: { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 },
            wi_anchor_position: { before: 0, after: 1 },
            extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
            regex_placement: { WORLD_INFO: 5 },
            DEFAULT_DEPTH: 4,
            NOTE_MODULE_NAME: '2_floating_prompt',
            chat_metadata: {},
            metadata_keys: { position: 'note_position', depth: 'note_depth', role: 'note_role' },
            extension_settings: { note: { allowWIScan: false } },
            shouldWIAddPrompt: false,
            world_info_budget: 100,
            world_info_budget_cap: 0,
            world_info_max_recursion_steps: 0,
            world_info_overflow_alert: false,
            world_info_recursive: false,
            world_info_min_activations: 0,
            world_info_min_activations_depth_max: 0,
            world_info_character_strategy: 0,
            event_types: {
                WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
                WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
                WORLD_INFO_ACTIVATED: 'world_info_activated',
            },
            eventSource: {
                emit: async (event, payload) => {
                    state.emitted.push({ event, payload });
                },
            },
            toastr: { warning: () => {} },
            sortFn: (a, b) => (b.order ?? 100) - (a.order ?? 100),
            filterByInclusionGroups: () => {},
            getTokenCountAsync: async () => 1,
            substituteParams: (text) => String(text ?? ''),
            getRegexedString: (text, _placement, opts = {}) => {
                if (text === 'REGEX_TO_EMPTY') return '';
                if (text === 'REGEX_WITH_COUNTER') {
                    state.regexCounterMacroCalls += 1;
                    return `COUNT_${state.regexCounterMacroCalls}`;
                }
                if (text === 'REWRITE_ME') {
                    return `REWRITTEN(d=${opts.depth ?? 'null'})`;
                }
                return text;
            },
            getGlobalLore: async () => state.globalLore,
            getCharacterLore: async () => [],
            getChatLore: async () => [],
            getPersonaLore: async () => [],
            parseDecorators: (content) => [[], content],
            getStringHash: (str) => str.length,
            addMissingWorldInfoFields: (entries) => entries,
            evaluateCharacterFilter: () => ({ pass: true }),
        });

        vmModule.runInContext(
            `${getSortedEntriesCode}\n${checkWorldInfoCode}\n${getWorldInfoPromptCode}\nglobalThis.getWorldInfoPrompt = getWorldInfoPrompt;`,
            context,
        );

        state.globalLore = [
            // before: two books with same uid=7 & identical content + one rewritten + one regex-to-empty
            { world: 'BookA', uid: 7, key: ['go'], content: 'DUP_TEXT', position: 0, order: 10, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 7, key: ['go'], content: 'DUP_TEXT', position: 0, order: 30, constant: true, ignoreBudget: true },
            { world: 'BookA', uid: 8, key: ['go'], content: 'REWRITE_ME', position: 0, order: 20, constant: true, ignoreBudget: true },
            { world: 'BookA', uid: 9, key: ['go'], content: 'REGEX_TO_EMPTY', position: 0, order: 40, constant: true, ignoreBudget: true },
            // after: includes counter macro in regex replacement
            { world: 'BookA', uid: 10, key: ['go'], content: 'AFTER_FIRST', position: 1, order: 10, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 11, key: ['go'], content: 'REGEX_WITH_COUNTER', position: 1, order: 20, constant: true, ignoreBudget: true },
            // anBefore & anAfter
            { world: 'BookA', uid: 12, key: ['go'], content: 'AN_TOP_1', position: 2, order: 10, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 13, key: ['go'], content: 'AN_TOP_2', position: 2, order: 20, constant: true, ignoreBudget: true },
            { world: 'BookA', uid: 14, key: ['go'], content: 'AN_BOT_1', position: 3, order: 10, constant: true, ignoreBudget: true },
            // atDepth: two entries in same (depth=2, role=USER), one in (depth=4, role=SYSTEM), one with undefined depth
            { world: 'BookA', uid: 15, key: ['go'], content: 'REWRITE_ME', position: 4, depth: 2, role: 1, order: 10, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 16, key: ['go'], content: 'DEPTH2_USER_HI', position: 4, depth: 2, role: 1, order: 25, constant: true, ignoreBudget: true },
            { world: 'BookA', uid: 17, key: ['go'], content: 'DEPTH_DEFAULT', position: 4, depth: undefined, role: undefined, order: 5, constant: true, ignoreBudget: true },
            // examples: EMTop & EMBottom
            { world: 'BookA', uid: 18, key: ['go'], content: 'EM_TOP', position: 5, order: 10, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 19, key: ['go'], content: 'EM_BOT', position: 6, order: 20, constant: true, ignoreBudget: true },
            // outlets: two entries in same outlet (.push order) + one missing outletName (skipped)
            { world: 'BookA', uid: 20, key: ['go'], content: 'OUT_HI', position: 7, outletName: 'my_outlet', order: 50, constant: true, ignoreBudget: true },
            { world: 'BookB', uid: 21, key: ['go'], content: 'OUT_LO', position: 7, outletName: 'my_outlet', order: 10, constant: true, ignoreBudget: true },
            { world: 'BookA', uid: 22, key: ['go'], content: 'OUT_NO_NAME', position: 7, outletName: '', order: 30, constant: true, ignoreBudget: true },
        ];

        const res = await context.getWorldInfoPrompt(['User: go'], 10000, true, { trigger: 'normal' });

        // Dry-run emits zero events and does not reset external effects
        expect(state.emitted).toEqual([]);
        expect(state.resetExternalCalls).toBe(0);

        // Counter macro in regex replacement executes exactly once on one dry-run
        expect(state.regexCounterMacroCalls).toBe(1);

        const src = res.promptEntrySources;
        expect(src.version).toBe(1);

        // Invariant: every slot matches promptEntrySources verbatim
        expect(src.before.map(e => e.content).join('\n')).toBe(res.worldInfoBefore);
        expect(src.after.map(e => e.content).join('\n')).toBe(res.worldInfoAfter);
        expect(src.anBefore.map(e => e.content)).toEqual(res.anBefore);
        expect(src.anAfter.map(e => e.content)).toEqual(res.anAfter);
        expect(src.examples.map(({ position, content }) => ({ position, content }))).toEqual(res.worldInfoExamples);
        expect(src.depth).toHaveLength(res.worldInfoDepth.length);
        for (let i = 0; i < res.worldInfoDepth.length; i += 1) {
            expect(src.depth[i].depth).toBe(res.worldInfoDepth[i].depth ?? 4);
            expect(src.depth[i].role).toBe(res.worldInfoDepth[i].role);
            expect(src.depth[i].entries.map(e => e.content)).toEqual(res.worldInfoDepth[i].entries);
        }
        expect(Object.keys(src.outlets)).toEqual(Object.keys(res.outletEntries));
        for (const [outletName, outletItems] of Object.entries(res.outletEntries)) {
            expect(src.outlets[outletName].map(e => e.content)).toEqual(outletItems);
        }

        // Exact identity separation (same uid across two books, identical content, regex-to-empty skipped)
        expect(src.before).toEqual([
            { world: 'BookA', uid: 7, content: 'DUP_TEXT' },
            { world: 'BookA', uid: 8, content: 'REWRITTEN(d=null)' },
            { world: 'BookB', uid: 7, content: 'DUP_TEXT' },
        ]);
        expect(src.after).toEqual([
            { world: 'BookA', uid: 10, content: 'AFTER_FIRST' },
            { world: 'BookB', uid: 11, content: 'COUNT_1' },
        ]);
        expect(src.anBefore).toEqual([
            { world: 'BookA', uid: 12, content: 'AN_TOP_1' },
            { world: 'BookB', uid: 13, content: 'AN_TOP_2' },
        ]);
        expect(src.anAfter).toEqual([
            { world: 'BookA', uid: 14, content: 'AN_BOT_1' },
        ]);
        expect(src.examples).toEqual([
            { world: 'BookA', uid: 18, content: 'EM_TOP', position: 0 },
            { world: 'BookB', uid: 19, content: 'EM_BOT', position: 1 },
        ]);
        expect(src.depth).toEqual([
            {
                depth: 2,
                role: 1,
                entries: [
                    { world: 'BookA', uid: 15, content: 'REWRITTEN(d=2)' },
                    { world: 'BookB', uid: 16, content: 'DEPTH2_USER_HI' },
                ],
            },
            {
                depth: 4,
                role: 0,
                entries: [
                    { world: 'BookA', uid: 17, content: 'DEPTH_DEFAULT' },
                ],
            },
        ]);
        // Outlets preserve .unshift() order (#6156, ascending order: 10 before 50)
        expect(src.outlets).toEqual({
            my_outlet: [
                { world: 'BookB', uid: 21, content: 'OUT_LO' },
                { world: 'BookA', uid: 20, content: 'OUT_HI' },
            ],
        });

        // Pure data only: entry.content in allActivatedEntries is not mutated by regex, and source objects are plain records
        const activatedList = [...res.allActivatedEntries];
        const rewrittenEntry = activatedList.find(e => e.world === 'BookA' && e.uid === 8);
        expect(rewrittenEntry.content).toBe('REWRITE_ME');
        expect(Object.keys(src.before[0]).sort()).toEqual(['content', 'uid', 'world']);
        expect(Object.keys(src.examples[0]).sort()).toEqual(['content', 'position', 'uid', 'world']);
    });

    test('R2: withChatSaveLock hard timeout releases lock, blocks late OVERWRITE retries, and watchChatLoads blocks A->B->A reloads', async () => {
        const { state, fns } = await createChatSaveVmHarness();
        state.saveChatHardTimeout = 25;

        let resolveLatePopup;
        let saveAttempts = 0;
        state.customFetchHandler = async (url, init) => {
            saveAttempts += 1;
            state.fetchRequests.push({ url, body: JSON.parse(init.body) });
            return { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: 'integrity' }) };
        };
        state.popupHandler = () => new Promise(resolve => { resolveLatePopup = resolve; });

        const timedOutOk = await fns.saveChatConditional();
        expect(timedOutOk).toBe(false);
        expect(state.isChatSaving).toBe(false);
        expect(state.activeSaveLockToken).toBe(0);
        expect(state.tokenCacheSaved).toBe(0);
        expect(state.itemizedSaved).toEqual([]);
        expect(saveAttempts).toBe(1);

        // User confirms OVERWRITE after the 60s hard timeout already released the lock -> must NOT fire a retry overwrite.
        resolveLatePopup('OVERWRITE');
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(saveAttempts).toBe(1);

        // A -> B -> A quick switch / reload increments chatLoadCount while waiting for the lock -> stale save aborts.
        state.saveChatHardTimeout = 5000;
        state.customFetchHandler = null;
        state.fetchRequests = [];
        state.isChatSaving = true;
        state.waitHook = async () => {
            state.chatLoadCount += 1;
            state.isChatSaving = false;
        };
        const afterReloadOk = await fns.saveChatConditional();
        expect(afterReloadOk).toBe(false);
        expect(state.fetchRequests).toEqual([]);
        expect(state.tokenCacheSaved).toBe(0);

        // Active chat load blocks non-snapshot saves.
        state.waitHook = null;
        state.isChatLoading = true;
        expect(await fns.saveChat()).toBe(false);
        expect(state.fetchRequests).toEqual([]);
    });

    test('R1 & R2: world-info persistence serializes per-book saves/deletes, preserves snapshots, isolates stale failures, and blocks destructive ops on save failure', async () => {
        const wiPath = fileURLToPath(new URL('../public/scripts/world-info.js', import.meta.url));
        const wiSource = fs.readFileSync(wiPath, 'utf8');
        const { migrateCharacterFilter } = await import('../public/scripts/world-info-character-filter.js');
        const { createWorldInfoPersistence } = await import('../public/scripts/util/world-info-persistence.js');

        // --- Part A: Direct persistence coordinator serialization, snapshot, delete ordering, and idle cleanup ---
        const disk = new Map();
        const cache = new Map();
        const events = [];
        const failures = [];
        let releaseSlowV1;
        let v1Started;
        const v1StartedPromise = new Promise(r => { v1Started = r; });

        const persistence = createWorldInfoPersistence({
            debounceMs: 25,
            onCacheSet: (name, data) => cache.set(name, data),
            onCacheDelete: (name) => cache.delete(name),
            onSave: async (name, data, payload) => {
                const parsed = JSON.parse(payload);
                if (name === 'BookSeq' && parsed.data.version === 1) {
                    v1Started();
                    await new Promise(r => { releaseSlowV1 = r; });
                    // Simulate v1 failing with HTTP 500 AFTER v2 was already queued
                    return false;
                }
                if (name === 'BookDeleteRace' && parsed.data.version === 1) {
                    v1Started();
                    await new Promise(r => { releaseSlowV1 = r; });
                    disk.set(name, parsed.data);
                    return true;
                }
                disk.set(name, parsed.data);
                return true;
            },
            onSaveSuccess: (name, data) => { events.push({ name, data }); },
            onSaveFailure: (name, _data, { isLatest }) => {
                failures.push({ name, isLatest });
                if (isLatest) {
                    cache.delete(name);
                }
            },
        });

        // A1: Slow v1 (which fails) followed by v2 on the same book -> v2 lands on disk & cache stays at v2 (v1 does NOT overwrite or clear cache).
        const mutableObj = { version: 1, entries: { 0: { content: 'v1' } } };
        const p1 = persistence.save('BookSeq', mutableObj, { immediately: true });
        await v1StartedPromise;
        // Mutating caller object after save() must NOT alter v1's captured snapshot.
        mutableObj.version = 2;
        mutableObj.entries[0].content = 'v2';
        const p2 = persistence.save('BookSeq', mutableObj, { immediately: true });
        releaseSlowV1();
        expect(await p1).toBe(false);
        expect(await p2).toBe(true);
        expect(disk.get('BookSeq').version).toBe(2);
        expect(cache.get('BookSeq').version).toBe(2);
        expect(failures).toEqual([{ name: 'BookSeq', isLatest: false }]);
        expect(persistence.getActiveBookCount()).toBe(0);

        // A2: Book deletion waits behind in-flight save so late write cannot resurrect deleted file.
        const v1DelStartedPromise = new Promise(r => { v1Started = r; });
        const saveBeforeDelete = persistence.save('BookDeleteRace', { version: 1 }, { immediately: true });
        await v1DelStartedPromise;
        const deletePromise = persistence.deleteBook('BookDeleteRace', async (name) => {
            disk.delete(name);
            return true;
        });
        releaseSlowV1();
        expect(await saveBeforeDelete).toBe(true);
        expect(await deletePromise).toBe(true);
        expect(disk.has('BookDeleteRace')).toBe(false);
        expect(cache.has('BookDeleteRace')).toBe(false);
        expect(persistence.getActiveBookCount()).toBe(0);

        // A3 (P0-1): Immediate save queued behind slow write must NOT be swallowed/spoofed by a later debounced edit.
        const savedOrder = [];
        let releaseSlowMoveTarget;
        let slowMoveTargetStarted;
        const slowMoveTargetPromise = new Promise(r => { slowMoveTargetStarted = r; });
        const p01 = createWorldInfoPersistence({
            debounceMs: 25,
            onCacheSet: (name, data) => cache.set(name, data),
            onCacheDelete: (name) => cache.delete(name),
            onSave: async (name, data) => {
                savedOrder.push(data.tag);
                if (data.tag === 'slow-v1') {
                    slowMoveTargetStarted();
                    await new Promise(r => { releaseSlowMoveTarget = r; });
                }
                disk.set(name, data);
                return true;
            },
        });
        const slowP = p01.save('BookP01', { tag: 'slow-v1' }, { immediately: true });
        await slowMoveTargetPromise;
        const immP = p01.save('BookP01', { tag: 'explicit-immediate' }, { immediately: true });
        await p01.save('BookP01', { tag: 'debounced-edit' }, { immediately: false });
        releaseSlowMoveTarget();
        expect(await slowP).toBe(true);
        expect(await immP).toBe(true);
        await new Promise(r => setTimeout(r, 60));
        expect(savedOrder).toContain('explicit-immediate');
        expect(savedOrder.indexOf('slow-v1')).toBeLessThan(savedOrder.indexOf('explicit-immediate'));
        expect(p01.getActiveBookCount()).toBe(0);

        // A4 (P1-1): Re-entrant immediate save triggered inside WORLDINFO_UPDATED listener must NOT deadlock.
        let reenteredSaved = false;
        const reenterDisk = new Map();
        const p11 = createWorldInfoPersistence({
            debounceMs: 20,
            onSave: async (name, data) => {
                reenterDisk.set(name, data);
                return true;
            },
            onSaveSuccess: async (name, data) => {
                if (data.version === 1) {
                    reenteredSaved = await p11.save(name, { version: 2 }, { immediately: true });
                }
            },
        });
        const reenterResult = await Promise.race([
            p11.save('BookReenter', { version: 1 }, { immediately: true }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Deadlock on re-entrant save')), 1000)),
        ]);
        expect(reenterResult).toBe(true);
        expect(reenteredSaved).toBe(true);
        expect(reenterDisk.get('BookReenter').version).toBe(2);
        expect(p11.getActiveBookCount()).toBe(0);

        // --- Part B: world-info.js business operations (load, debounced isolation, rename, move, copy, create, delete) ---
        const migrateCode = extractJsFunction(wiSource, 'function migrateWorldInfoData(');
        const loadCode = extractJsFunction(wiSource, 'export async function loadWorldInfo(');
        const saveInternalCode = extractJsFunction(wiSource, 'async function _save(');
        const saveCode = extractJsFunction(wiSource, 'export async function saveWorldInfo(');
        const renameCode = extractJsFunction(wiSource, 'async function renameWorldInfo(');
        const resolveTargetCode = extractJsFunction(wiSource, 'async function resolveWorldInfoWriteTarget(');
        const deleteCode = extractJsFunction(wiSource, 'export async function deleteWorldInfo(');
        const createCode = extractJsFunction(wiSource, 'export async function createNewWorldInfo(');
        const moveCode = extractJsFunction(wiSource, 'export async function moveWorldInfoEntry(');
        const getFreeUidCode = extractJsFunction(wiSource, 'export function getFreeWorldEntryUid(');

        const wiDisk = new Map([
            ['LegacyBook', { entries: { 0: { uid: 0, key: ['k'], content: 'legacy', characterFilter: { isExclude: false, names: ['Alice'], tags: [] } } } }],
            ['BookA', { entries: { 0: { uid: 0, comment: 'Entry A', content: 'A0' } } }],
            ['BookB', { entries: {} }],
            ['BookC', { entries: { 0: { uid: 0, comment: 'Entry C', content: 'C0' } } }],
        ]);
        const edits = [];
        const deletes = [];
        const emitted = [];
        const toasts = { error: [], warning: [], success: [] };
        let failEditBook = null;
        let failDeleteBook = null;
        let renamePopupTarget = 'BookD';
        let overwriteConfirmResult = true;
        const overwriteCalls = [];
        let slowEditHook = null;

        const vmModule = await import('node:vm');
        const worldInfoCache = new Map();
        const context = vmModule.createContext({
            console: { warn: () => {}, error: () => {}, debug: () => {}, log: () => {} },
            Map,
            Object,
            Array,
            JSON,
            Number,
            String,
            Boolean,
            Math,
            structuredClone,
            setTimeout,
            clearTimeout,
            worldInfoCache,
            world_names: ['LegacyBook', 'BookA', 'BookB', 'BookC'],
            selected_world_info: [],
            power_user: { persona_description_lorebook: '', personas: {} },
            user_avatar: '',
            menu_type: 'edit',
            debounce_timeout: { relaxed: 20 },
            event_types: { WORLDINFO_UPDATED: 'WORLDINFO_UPDATED' },
            eventSource: {
                emit: async (type, name, data) => { emitted.push({ type, name, data }); },
            },
            toastr: {
                error: (m) => toasts.error.push(m),
                warning: (m) => toasts.warning.push(m),
                success: (m) => toasts.success.push(m),
            },
            t: (strings, ...values) => Array.isArray(strings)
                ? strings.reduce((acc, s, i) => acc + s + (values[i] ?? ''), '')
                : String(strings),
            Popup: { show: { input: async () => renamePopupTarget } },
            equalsIgnoreCaseAndAccents: (a, b) => a.toLowerCase() === b.toLowerCase(),
            getSanitizedFilename: async (n) => String(n).replace(/[<>:"/\\|?*]/g, '').trim(),
            checkOverwriteExistingData: async (_type, existingNames, name, opts) => {
                overwriteCalls.push({ name, opts });
                const exists = existingNames.some(x => x.toLowerCase() === name.toLowerCase());
                if (!exists) return true;
                return overwriteConfirmResult;
            },
            updateWorldInfoList: async () => { context.world_names = Array.from(wiDisk.keys()); },
            updateWorldInfoLinks: async () => {},
            getWIElement: () => ({ prop: () => {} }),
            hideWorldEditor: async () => {},
            deleteWIOriginalDataValue: () => {},
            reloadEditor: () => {},
            setWorldInfoButtonClass: () => {},
            saveSettingsDebounced: () => {},
            saveCharacterDebounced: () => {},
            getOrCreatePersonaDescriptor: () => ({ lorebook: '' }),
            $: () => {
                const chain = {
                    val: () => chain,
                    trigger: () => chain,
                    toggleClass: () => chain,
                };
                return chain;
            },
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            migrateCharacterFilter,
            createWorldInfoPersistence,
            fetch: async (url, init) => {
                const body = JSON.parse(init.body);
                if (url === '/api/worldinfo/get') {
                    if (!wiDisk.has(body.name)) return { ok: false, status: 404 };
                    return { ok: true, status: 200, json: async () => structuredClone(wiDisk.get(body.name)) };
                }
                if (url === '/api/worldinfo/edit') {
                    if (slowEditHook) {
                        await slowEditHook(body);
                    }
                    edits.push(body.name);
                    if (body.name === failEditBook) return { ok: false, status: 500 };
                    wiDisk.set(body.name, structuredClone(body.data));
                    return { ok: true, status: 200 };
                }
                if (url === '/api/worldinfo/delete') {
                    deletes.push(body.name);
                    if (body.name === failDeleteBook) return { ok: false, status: 500 };
                    wiDisk.delete(body.name);
                    return { ok: true, status: 200 };
                }
                throw new Error(`Unexpected URL: ${url}`);
            },
        });

        const persistenceSetup = `
            const worldInfoPersistence = createWorldInfoPersistence({
                onSave: (name, data, payload) => _save(name, data, payload),
                onSaveSuccess: async (name, data) => { await eventSource.emit(event_types.WORLDINFO_UPDATED, name, data); },
                onSaveFailure: (name, _data, { isLatest }) => {
                    if (isLatest) worldInfoCache.delete(name);
                    toastr.error('save failed: ' + name);
                },
                onConflict: (name) => {
                    toastr.warning('conflict: ' + name);
                },
                onCacheSet: (name, data) => worldInfoCache.set(name, data),
                onCacheDelete: (name) => worldInfoCache.delete(name),
                debounceMs: debounce_timeout.relaxed,
            });
        `;
        vmModule.runInContext(
            `${migrateCode}\n${loadCode}\n${saveInternalCode}\n${persistenceSetup}\n${resolveTargetCode}\n${saveCode}\n${deleteCode}\n${renameCode}\n${createCode}\n${getFreeUidCode}\n${moveCode}\nglobalThis.wi = { loadWorldInfo, saveWorldInfo, deleteWorldInfo, renameWorldInfo, createNewWorldInfo, moveWorldInfoEntry, worldInfoCache };`,
            context,
        );

        // B1: Read-only load migrates in memory with ZERO disk writes.
        const loaded = await context.wi.loadWorldInfo('LegacyBook');
        expect(Array.isArray(loaded.entries[0].characterFilter)).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(edits).toEqual([]);

        // B2: Move entry when target save fails (HTTP 500) -> source BookA untouched, returns false.
        failEditBook = 'BookB';
        const movedFailed = await context.wi.moveWorldInfoEntry('BookA', 'BookB', 0, { deleteOriginal: true });
        expect(movedFailed).toBe(false);
        expect(Object.keys(wiDisk.get('BookA').entries)).toEqual(['0']);
        expect(Object.keys(wiDisk.get('BookB').entries)).toEqual([]);

        // B3: Copy entry when target save fails -> returns false, no success toast.
        toasts.success.length = 0;
        const copyFailed = await context.wi.moveWorldInfoEntry('BookA', 'BookB', 0, { deleteOriginal: false });
        expect(copyFailed).toBe(false);
        expect(toasts.success).toEqual([]);

        // B4: Move partial success (target BookB succeeds, source BookA delete-save fails) -> BOTH copies kept, warning shown, returns false.
        failEditBook = 'BookA';
        toasts.warning.length = 0;
        const movePartial = await context.wi.moveWorldInfoEntry('BookA', 'BookB', 0, { deleteOriginal: true });
        expect(movePartial).toBe(false);
        expect(Object.keys(wiDisk.get('BookA').entries)).toEqual(['0']);
        expect(Object.keys(wiDisk.get('BookB').entries)).toEqual(['0']);
        expect(toasts.warning.length).toBeGreaterThan(0);

        // B5: Rename C -> D when D save returns HTTP 500 -> C is NEVER deleted!
        edits.length = 0;
        deletes.length = 0;
        failEditBook = 'BookD';
        renamePopupTarget = 'BookD';
        await context.wi.renameWorldInfo('BookC', wiDisk.get('BookC'));
        expect(deletes).toEqual([]);
        expect(wiDisk.has('BookC')).toBe(true);
        expect(wiDisk.has('BookD')).toBe(false);

        // B6: Create new book when save returns HTTP 500 -> returns false.
        failEditBook = 'BrokenNewBook';
        expect(await context.wi.createNewWorldInfo('BrokenNewBook')).toBe(false);
        expect(wiDisk.has('BrokenNewBook')).toBe(false);

        // B7: Delete book when HTTP 500 -> returns false and keeps cache/disk intact.
        failEditBook = null;
        failDeleteBook = 'BookC';
        await context.wi.loadWorldInfo('BookC');
        expect(await context.wi.deleteWorldInfo('BookC')).toBe(false);
        expect(wiDisk.has('BookC')).toBe(true);
        expect(worldInfoCache.has('BookC')).toBe(true);

        // B8 (P0-3): Rename TestP -> TestP? (same sanitized file) must reject without writing or deleting.
        failDeleteBook = null;
        wiDisk.set('TestP', { entries: { 0: { uid: 0, content: 'keep' } } });
        context.world_names.push('TestP');
        edits.length = 0;
        deletes.length = 0;
        renamePopupTarget = 'TestP?';
        await context.wi.renameWorldInfo('TestP', wiDisk.get('TestP'));
        expect(edits).toEqual([]);
        expect(deletes).toEqual([]);
        expect(wiDisk.has('TestP')).toBe(true);

        // B9 (P0-3): Rename to existing book asks overwrite confirmation; cancel preserves both; create overwrite 500 preserves old book.
        overwriteConfirmResult = false;
        renamePopupTarget = 'BookC';
        await context.wi.renameWorldInfo('TestP', wiDisk.get('TestP'));
        expect(edits).toEqual([]);
        expect(deletes).toEqual([]);
        expect(wiDisk.has('TestP')).toBe(true);
        expect(wiDisk.has('BookC')).toBe(true);

        overwriteConfirmResult = true;
        overwriteCalls.length = 0;
        failEditBook = 'TestP';
        expect(await context.wi.createNewWorldInfo('TestP', { interactive: true })).toBe(false);
        expect(overwriteCalls[0].opts.deleteAction).toBeUndefined();
        expect(wiDisk.get('TestP').entries[0].content).toBe('keep');

        // B10 (P0-1 & P0-2): Move while target book has slow save + concurrent debounced edit on target + concurrent new entry on source
        // -> BOTH target's concurrent edit + moved entry AND source's new entry survive on disk!
        failEditBook = null;
        wiDisk.set('MoveSrc2', { entries: { 0: { uid: 0, comment: 'Moved', content: 'MOVED_DATA' } } });
        wiDisk.set('MoveDst2', { entries: {} });
        context.world_names.push('MoveSrc2', 'MoveDst2');
        worldInfoCache.delete('MoveSrc2');
        worldInfoCache.delete('MoveDst2');

        let releaseSlowDst;
        let dstSlowStarted;
        let slowedDstOnce = false;
        const dstSlowPromise = new Promise(r => { dstSlowStarted = r; });
        slowEditHook = async (body) => {
            if (!slowedDstOnce && body.name === 'MoveDst2' && body.data?.entries?.['5']?.content === 'SLOW_INIT') {
                slowedDstOnce = true;
                dstSlowStarted();
                await new Promise(r => { releaseSlowDst = r; });
            }
        };

        const slowDstSave = context.wi.saveWorldInfo('MoveDst2', { entries: { 5: { uid: 5, content: 'SLOW_INIT' } } }, true);
        await dstSlowPromise;

        const movePromise = context.wi.moveWorldInfoEntry('MoveSrc2', 'MoveDst2', 0, { deleteOriginal: true });
        // Concurrent debounced edit on target while move waits
        await context.wi.saveWorldInfo('MoveDst2', {
            entries: {
                5: { uid: 5, content: 'SLOW_INIT' },
                6: { uid: 6, content: 'CONCURRENT_TARGET_EDIT' },
            },
        }, false);
        // Concurrent new entry added to source while move waits on target
        const srcLive = await context.wi.loadWorldInfo('MoveSrc2');
        srcLive.entries[1] = { uid: 1, comment: 'NewOnSrc', content: 'NEW_SOURCE_ENTRY' };
        expect(await context.wi.saveWorldInfo('MoveSrc2', srcLive, true)).toBe(true);

        releaseSlowDst();
        expect(await slowDstSave).toBe(true);
        expect(await movePromise).toBe(true);
        await new Promise(r => setTimeout(r, 60));

        const finalDstContents = Object.values(wiDisk.get('MoveDst2').entries).map(e => e.content).sort();
        const finalSrcContents = Object.values(wiDisk.get('MoveSrc2').entries).map(e => e.content).sort();
        expect(finalDstContents).toEqual(['CONCURRENT_TARGET_EDIT', 'MOVED_DATA', 'SLOW_INIT']);
        expect(finalSrcContents).toEqual(['NEW_SOURCE_ENTRY']);
        slowEditHook = null;

        // B11 (P0-2 conflict): If the moved entry itself changed in source while waiting on target, abort deleting source and keep both copies.
        wiDisk.set('MoveSrc3', { entries: { 0: { uid: 0, comment: 'Orig', content: 'V1_TEXT' } } });
        wiDisk.set('MoveDst3', { entries: {} });
        context.world_names.push('MoveSrc3', 'MoveDst3');
        worldInfoCache.delete('MoveSrc3');
        worldInfoCache.delete('MoveDst3');

        let releaseSlowDst3;
        let dst3Started;
        const dst3StartedP = new Promise(r => { dst3Started = r; });
        slowEditHook = async (body) => {
            if (body.name === 'MoveDst3' && body.data?.entries?.['0']?.content === 'V1_TEXT') {
                dst3Started();
                await new Promise(r => { releaseSlowDst3 = r; });
            }
        };
        const conflictMoveP = context.wi.moveWorldInfoEntry('MoveSrc3', 'MoveDst3', 0, { deleteOriginal: true });
        await dst3StartedP;
        const src3Mut = await context.wi.loadWorldInfo('MoveSrc3');
        src3Mut.entries[0].content = 'EDITED_WHILE_MOVING';
        await context.wi.saveWorldInfo('MoveSrc3', src3Mut, true);
        releaseSlowDst3();
        expect(await conflictMoveP).toBe(false);
        expect(wiDisk.get('MoveSrc3').entries[0].content).toBe('EDITED_WHILE_MOVING');
        expect(wiDisk.get('MoveDst3').entries[0].content).toBe('V1_TEXT');
        slowEditHook = null;

        // B12 (P0-1 in-flight write conflict): While move's write to target is already in-flight,
        // a concurrent save using an older pre-move snapshot must be rejected (false + conflict warning)
        // instead of overwriting the moved entry on disk.
        wiDisk.set('MoveSrc4', { entries: { 0: { uid: 0, comment: 'InFlightMove', content: 'MOVED_4' } } });
        wiDisk.set('MoveDst4', { entries: { 0: { uid: 0, comment: 'Orig4', content: 'ORIG_4' } } });
        context.world_names.push('MoveSrc4', 'MoveDst4');
        worldInfoCache.delete('MoveSrc4');
        worldInfoCache.delete('MoveDst4');

        // Caller loads pre-move snapshot of target before move starts
        const staleDst4 = structuredClone(await context.wi.loadWorldInfo('MoveDst4'));
        const loadedStaleDst4 = await context.wi.loadWorldInfo('MoveDst4');

        let releaseMove4Write;
        let move4WriteStarted;
        const move4WriteStartedP = new Promise(r => { move4WriteStarted = r; });
        slowEditHook = async (body) => {
            if (body.name === 'MoveDst4' && Object.values(body.data.entries).some(e => e.content === 'MOVED_4')) {
                move4WriteStarted();
                await new Promise(r => { releaseMove4Write = r; });
            }
        };

        const move4P = context.wi.moveWorldInfoEntry('MoveSrc4', 'MoveDst4', 0, { deleteOriginal: true });
        await move4WriteStartedP;

        // While MoveDst4 HTTP save is in-flight, both stale loaded ref AND untagged literal snapshot are rejected!
        loadedStaleDst4.entries[0].content = 'STALE_EDIT_OVERWRITE';
        const staleEditDebouncedOk = await context.wi.saveWorldInfo('MoveDst4', loadedStaleDst4, false);
        const staleLiteralImmediateOk = await context.wi.saveWorldInfo('MoveDst4', staleDst4, true);
        expect(staleEditDebouncedOk).toBe(false);
        expect(staleLiteralImmediateOk).toBe(false);

        releaseMove4Write();
        expect(await move4P).toBe(true);
        await new Promise(r => setTimeout(r, 45));
        // Even AFTER move finishes, the pre-move loadedStaleDst4 is still rejected!
        expect(await context.wi.saveWorldInfo('MoveDst4', loadedStaleDst4, true)).toBe(false);
        expect(Object.values(wiDisk.get('MoveDst4').entries).map(e => e.content).sort()).toEqual(['MOVED_4', 'ORIG_4']);
        expect(Object.keys(wiDisk.get('MoveSrc4').entries)).toEqual([]);

        // Reloading fresh target after move lets subsequent edits save normally!
        slowEditHook = null;
        const freshDst4 = await context.wi.loadWorldInfo('MoveDst4');
        freshDst4.entries[9] = { uid: 9, content: 'FRESH_AFTER_MOVE' };
        expect(await context.wi.saveWorldInfo('MoveDst4', freshDst4, true)).toBe(true);
        expect(Object.values(wiDisk.get('MoveDst4').entries).map(e => e.content).sort()).toEqual(['FRESH_AFTER_MOVE', 'MOVED_4', 'ORIG_4']);

        // B13 (P0-2 case-insensitive overwrite): Creating 'casebook' over existing 'CaseBook' reuses canonical
        // 'CaseBook' and issues ZERO delete requests so case-insensitive filesystems never self-delete.
        wiDisk.set('CaseBook', { entries: { 0: { uid: 0, content: 'OLD_CASE' } } });
        context.world_names.push('CaseBook');
        edits.length = 0;
        deletes.length = 0;
        overwriteConfirmResult = true;
        expect(await context.wi.createNewWorldInfo('casebook', { interactive: true })).toBe(true);
        expect(edits).toEqual(['CaseBook']);
        expect(deletes).toEqual([]);
        expect(wiDisk.has('CaseBook')).toBe(true);
        expect(Object.keys(wiDisk.get('CaseBook').entries)).toEqual([]);
    });

    test('R3: expired chat save locks block late branch/checkpoint writes, stale compression sends, stale editGroup, and A->B->A reload hijacks', async () => {
        // 1. createBranch: slow /api/characters/chats exceeds lock hardTimeout -> late response must NOT call /api/chats/save
        {
            const { state, fns } = await createBranchAndGroupVmHarness();
            state.saveMode = 'ok';
            state.saveChatHardTimeout = 25;
            let releaseList;
            state.customFetchHook = async (url) => {
                if (url === '/api/characters/chats') {
                    await new Promise(r => { releaseList = r; });
                    return { ok: true, status: 200, json: async () => ({ 0: { file_name: 'Alice - Main.jsonl' } }) };
                }
                return undefined;
            };
            const branchPromise = fns.createBranch(0);
            expect(await branchPromise).toBeUndefined();
            expect(state.isChatSaving).toBe(false);
            releaseList();
            await new Promise(r => setTimeout(r, 25));
            expect(state.requests.filter(r => r.url === '/api/chats/save')).toEqual([]);
        }

        // 2. saveChatConditional: lock expires during async compressRequest -> must NOT send /api/chats/save
        {
            const { state, fns } = await createBranchAndGroupVmHarness();
            state.saveMode = 'ok';
            state.saveChatHardTimeout = 25;
            let releaseCompress;
            state.customCompressHook = async () => {
                await new Promise(r => { releaseCompress = r; });
            };
            const saved = await fns.saveChatConditional();
            expect(saved).toBe(false);
            expect(state.isChatSaving).toBe(false);
            releaseCompress();
            await new Promise(r => setTimeout(r, 25));
            expect(state.requests.filter(r => r.url === '/api/chats/save')).toEqual([]);
        }

        // 3. saveGroupChat: lock expires while /api/chats/group/save is in flight -> late 200 must NOT call editGroup()
        {
            const { state, fns } = await createBranchAndGroupVmHarness();
            state.selected_group = 'grp-1';
            state.saveMode = 'ok';
            state.saveChatHardTimeout = 25;
            let releaseGroupSave;
            state.customFetchHook = async (url) => {
                if (url === '/api/chats/group/save') {
                    await new Promise(r => { releaseGroupSave = r; });
                    return { ok: true, status: 200, json: async () => ({ result: 'ok' }) };
                }
                return undefined;
            };
            const saved = await fns.saveChatConditional();
            expect(saved).toBe(false);
            expect(state.isChatSaving).toBe(false);
            releaseGroupSave();
            await new Promise(r => setTimeout(r, 25));
            expect(state.editedGroups).toEqual([]);
        }

        // 4. branchChat: A -> B -> A same-chat reload while branching -> watchChatLoads prevents hijacking reloaded chat
        {
            const { state, fns } = await createBranchAndGroupVmHarness();
            state.saveMode = 'ok';
            state.customFetchHook = async (url) => {
                if (url === '/api/characters/chats') {
                    // Simulate A -> B -> A reload (same avatar & chat name, bumped chatLoadCount)
                    state.chatLoadCount += 1;
                    return { ok: true, status: 200, json: async () => ({ 0: { file_name: 'Alice - Main.jsonl' } }) };
                }
                return undefined;
            };
            const branchName = await fns.branchChat(0);
            expect(branchName).toBe('Alice - Main - Branch #1');
            expect(state.itemizedSaved).toEqual([]);
            expect(state.openedCharacterChats).toEqual([]);
        }
    });

    test('R4: world-info dry-run computes AN entries without mutating real Author Note extension prompt slot', async () => {
        const wiPath = fileURLToPath(new URL('../public/scripts/world-info.js', import.meta.url));
        const wiSource = fs.readFileSync(wiPath, 'utf8');
        const getWorldInfoPromptCode = extractJsFunction(wiSource, 'export async function getWorldInfoPrompt(');
        const getSortedEntriesCode = extractJsFunction(wiSource, 'export async function getSortedEntries(');
        const checkWorldInfoCode = extractJsFunction(wiSource, 'export async function checkWorldInfo(');

        const extensionPrompts = {
            '2_floating_prompt': { value: 'BASE', position: 1, depth: 4, scan: false, role: 0 },
        };
        const setPromptCalls = [];
        const contextObj = {
            extensionPrompts,
            tagMap: {},
            setExtensionPrompt: (key, value) => {
                setPromptCalls.push({ key, value });
                extensionPrompts[key] = { ...extensionPrompts[key], value };
            },
        };

        const vmModule = await import('node:vm');
        const vmCtx = vmModule.createContext({
            console: { log: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
            Map,
            Set,
            Array,
            Object,
            Math,
            Number,
            String,
            Boolean,
            Promise,
            JSON,
            structuredClone,
            getContext: () => contextObj,
            WorldInfoBuffer: class {
                constructor() {}
                addInject() {}
                get() { return ''; }
                getDepth() { return 1; }
                matchKeys() { return true; }
                addRecurse() {}
                hasRecurse() { return false; }
                advanceScan() {}
                resetExternalEffects() {}
                getExternallyActivated() { return null; }
            },
            WorldInfoTimedEffects: class {
                checkTimedEffects() {}
                isEffectActive() { return false; }
                setTimedEffects() {}
                cleanUp() {}
            },
            defaultGlobalScanData: { trigger: 'normal' },
            world_info_budget: 25,
            world_info_budget_cap: 0,
            world_info_max_recursion_steps: 0,
            world_info_min_activations: 0,
            world_info_min_activations_depth_max: 0,
            world_info_character_strategy: 1,
            world_info_insertion_strategy: { evenly: 0, character_first: 1, global_first: 2 },
            world_info_logic: { AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3 },
            world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
            scan_state: { NONE: 0, INITIAL: 1, RECURSION: 2, MIN_ACTIVATIONS: 3 },
            wi_anchor_position: { before: 0, after: 1 },
            DEFAULT_DEPTH: 4,
            sortFn: (a, b) => (b.order ?? 0) - (a.order ?? 0),
            parseDecorators: (c) => [[], c],
            getStringHash: (s) => s.length,
            addMissingWorldInfoFields: (entries) => entries,
            evaluateCharacterFilter: () => ({ pass: true, reason: '' }),
            getTagKeyForEntity: () => null,
            getCharaFilename: () => 'Alice',
            this_chid: 0,
            user_avatar: '',
            getGlobalLore: async () => ([
                { uid: 0, world: 'BookAN', order: 100, position: 2, constant: true, content: 'TOP_LORE', key: [], keysecondary: [], disable: false, probability: 100, useProbability: false },
                { uid: 1, world: 'BookAN', order: 90, position: 3, constant: true, content: 'BOT_LORE', key: [], keysecondary: [], disable: false, probability: 100, useProbability: false },
            ]),
            getCharacterLore: async () => [],
            getChatLore: async () => [],
            getPersonaLore: async () => [],
            eventSource: { emit: async () => {} },
            event_types: { WORLDINFO_ENTRIES_LOADED: 'WORLDINFO_ENTRIES_LOADED', WORLDINFO_SCAN_DONE: 'WORLDINFO_SCAN_DONE', WORLD_INFO_ACTIVATED: 'WORLD_INFO_ACTIVATED' },
            getExtensionPromptByName: async () => '',
            getTokenCountAsync: async (t) => String(t).length,
            substituteParams: (s) => s,
            getRegexedString: (s) => s,
            regex_placement: { WORLD_INFO: 5 },
            filterByInclusionGroups: () => {},
            extension_prompt_roles: { SYSTEM: 0 },
            shouldWIAddPrompt: true,
            NOTE_MODULE_NAME: '2_floating_prompt',
            chat_metadata: { note_position: 1, note_depth: 4, note_role: 0 },
            metadata_keys: { position: 'note_position', depth: 'note_depth', role: 'note_role' },
            extension_settings: { note: { allowWIScan: false } },
            world_info_overflow_alert: false,
            toastr: { warning: () => {} },
            t: (s) => String(s),
            world_info_depth: 2,
            world_info_recursive: false,
        });

        vmModule.runInContext(
            `${getSortedEntriesCode}\n${checkWorldInfoCode}\n${getWorldInfoPromptCode}\nglobalThis.getWorldInfoPrompt = getWorldInfoPrompt;`,
            vmCtx,
        );

        // Two consecutive dry-runs must return full AN arrays + sources while leaving NOTE_MODULE_NAME untouched.
        const dry1 = await vmCtx.getWorldInfoPrompt(['hello'], 4000, true, { trigger: 'normal' });
        const dry2 = await vmCtx.getWorldInfoPrompt(['hello'], 4000, true, { trigger: 'normal' });
        expect(dry1.anBefore).toEqual(['TOP_LORE']);
        expect(dry1.anAfter).toEqual(['BOT_LORE']);
        expect(dry1.promptEntrySources.anBefore.map(x => x.content)).toEqual(['TOP_LORE']);
        expect(dry1.promptEntrySources.anAfter.map(x => x.content)).toEqual(['BOT_LORE']);
        expect(dry2.anBefore).toEqual(['TOP_LORE']);
        expect(setPromptCalls).toEqual([]);
        expect(extensionPrompts['2_floating_prompt'].value).toBe('BASE');

        // Real non-dry-run scan still injects ANTop + BASE + ANBottom into NOTE_MODULE_NAME.
        await vmCtx.getWorldInfoPrompt(['hello'], 4000, false, { trigger: 'normal' });
        expect(setPromptCalls.length).toBe(1);
        expect(extensionPrompts['2_floating_prompt'].value).toBe('TOP_LORE\nBASE\nBOT_LORE');
    });

    test('R6: setAdditionalParameters and getAdditionalParameters reject Vertex AI source consistently', async () => {
        const openaiPath = fileURLToPath(new URL('../public/scripts/openai.js', import.meta.url));
        const openaiSource = fs.readFileSync(openaiPath, 'utf8');
        const getAdditionalCode = extractJsFunction(openaiSource, 'export function getAdditionalParameters(');
        const setAdditionalCode = extractJsFunction(openaiSource, 'export function setAdditionalParameters(');

        const warnings = [];
        const oaiSettings = {
            chat_completion_source: 'vertexai',
            additional_parameters: { vertexai: { include_body: 'stale: 1' } },
        };
        const vmModule = await import('node:vm');
        const vmCtx = vmModule.createContext({
            Object,
            String,
            oai_settings: oaiSettings,
            chat_completion_sources: { VERTEXAI: 'vertexai', CUSTOM: 'custom', MAKERSUITE: 'makersuite' },
            ADDITIONAL_PARAMETER_FIELDS: ['include_body', 'exclude_body', 'include_headers'],
            toastr: { warning: (msg) => warnings.push(msg) },
            customConnectionEdited: () => {},
            renderAdditionalParametersSummary: () => {},
            saveSettingsDebounced: () => {},
        });
        vmModule.runInContext(
            `${getAdditionalCode}\n${setAdditionalCode}\nglobalThis.api = { getAdditionalParameters, setAdditionalParameters };`,
            vmCtx,
        );

        expect(vmCtx.api.getAdditionalParameters(oaiSettings, 'vertexai')).toEqual({
            include_body: '',
            exclude_body: '',
            include_headers: '',
        });

        vmCtx.api.setAdditionalParameters({ include_body: 'reasoning_effort: xhigh' }, 'vertexai');
        expect(warnings.length).toBe(1);
        expect(oaiSettings.additional_parameters.vertexai).toBeUndefined();

        // Non-Vertex sources continue to store additional parameters normally.
        vmCtx.api.setAdditionalParameters({ include_body: 'top_p: 0.9' }, 'makersuite');
        expect(oaiSettings.additional_parameters.makersuite.include_body).toBe('top_p: 0.9');
    });
});
