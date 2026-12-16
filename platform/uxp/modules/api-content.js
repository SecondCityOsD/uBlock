/*******************************************************************************

    uBlock Origin for UXP - WebExtension runtime
    Copyright (C) 2026-present uBlock-UXP contributors

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see {http://www.gnu.org/licenses/}.

*/

// Content scripts: the manifest's content_scripts, contentScripts.register(),
// tabs.executeScript()/insertCSS()/removeCSS(), the tabs.sendMessage()/
// tabs.connect() side of messaging, the page elements which the extension
// hides as they start loading (browser.uxp.onElementLoad, see ElementLoads),
// and the scripts it gives each document as it starts
// (browser.uxp.onDocumentStart, see DocumentScripts).
//
// As in Firefox, a document gets one content-script context: an Xray sandbox
// whose prototype is the document's window, with the expanded principal
// [page, extension]. All of the extension's scripts for that document run
// in it -- declared, registered, then injected ones -- so they share their
// globals (uBO's contentscript-extra.js uses the vAPI which vapi.js made).
// document_start scripts run from `document-element-inserted`, before any
// script of the page. Some documents never get that notification: an
// initial about:blank document, created complete, is caught when its window
// is created; the about:blank document which then replaces it in the same
// window (Gecko loads one into a frame without src), when it becomes
// interactive.
//
// Loaded into Extension.jsm's global (see there).

/* global Blob, Cc, Ci, Cr, Cu, Services, NetUtil, URL, NAME_PREFIX, XUL_NS,
          dispatch, dispatchSoon, MatchPattern, windowUtilsOf, Context,
          EventManager, ExtensionError, PageValue, apiSync, apiAsync,
          injectAPI, setTimeout, clearTimeout */
/* exported createContentAPIs */

'use strict';

var { createContentAPIs } = (( ) => {

const RUN_AT = new Set([ 'document_start', 'document_end', 'document_idle' ]);
const DOCUMENT_TOPICS = [
    'document-element-inserted',
    'content-document-global-created',
    'content-document-interactive',
];
const NO_HOST_PERMISSION = 'Missing host permission for the tab';
const NOT_CLONEABLE = 'Script returned non-structured-clonable data';
const { AGENT_SHEET, AUTHOR_SHEET, USER_SHEET } = Ci.nsIDOMWindowUtils;
// chrome://page-scripts/content/ (see PageScripts)
const PAGE_SCRIPTS_PACKAGE = 'page-scripts';

/******************************************************************************/

const parseURL = function(spec) {
    try {
        return new URL(spec);
    } catch {
    }
    return null;
};

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const globToRegex = function(glob) {
    const body = String(glob).split(/([*?])/).map(part => {
        if ( part === '*' ) { return '.*'; }
        if ( part === '?' ) { return '.'; }
        return escapeRegex(part);
    }).join('');
    return new RegExp(`^${body}$`);
};

const checkRunAt = function(runAt) {
    if ( runAt === undefined ) { return 'document_idle'; }
    if ( RUN_AT.has(runAt) === false ) {
        throw new ExtensionError(`Invalid runAt: ${runAt}`);
    }
    return runAt;
};

// A script's world: its isolated content-script sandbox, or the page's own
// global (`MAIN`, Firefox 128).
const checkWorld = function(world) {
    if ( world === undefined || world === 'ISOLATED' ) { return 'ISOLATED'; }
    if ( world === 'MAIN' ) { return 'MAIN'; }
    throw new ExtensionError(`Invalid world: ${world}`);
};

const checkCSSOrigin = function(cssOrigin) {
    if ( cssOrigin === undefined || cssOrigin === 'author' ) { return AUTHOR_SHEET; }
    if ( cssOrigin === 'user' ) { return USER_SHEET; }
    throw new ExtensionError(`Invalid cssOrigin: ${cssOrigin}`);
};

// The ([tabId], details) argument forms of executeScript() & co.
const tabIdAndDetails = function(args) {
    const [ first, second ] = args;
    if ( first !== null && typeof first === 'object' ) {
        return [ undefined, first ];
    }
    if ( second === null || typeof second !== 'object' ) {
        throw new ExtensionError('Missing details');
    }
    return [ first === null ? undefined : first, second ];
};

const frameIdOption = options =>
    options !== null && typeof options === 'object' && typeof options.frameId === 'number'
        ? options.frameId
        : undefined;

// Calls reaching into pages complete as a task of their own, as in Firefox,
// where they cross processes; style sheets, in a microtask (see
// dispatchSoon()): mostly asked for by a message of the page's content script.
const nextTask = ( ) => new Promise(resolve => { dispatch(resolve); });
const nextMicrotask = ( ) => new Promise(resolve => { dispatchSoon(resolve); });

// The URLs a document is matched by: its own, or with matchAboutBlank, for
// about:blank and about:srcdoc, its principal's -- the URL of the document
// which created it. With matchOriginAsFallback (Firefox 128), blob: frames
// too are matched by their principal's; data: frames, whose principals are
// opaque, are not. System and expanded principals have no URL.
const documentURLsOf = function(doc) {
    const spec = doc.documentURI;
    const isAboutBlank = /^about:(?:blank|srcdoc)(?:[?#]|$)/.test(spec);
    let originURL = null;
    if ( isAboutBlank || spec.startsWith('blob:') ) {
        try {
            originURL = parseURL(doc.nodePrincipal.URI.spec);
        } catch {
        }
    }
    return {
        url: isAboutBlank ? null : parseURL(spec),
        aboutBlankURL: isAboutBlank ? originURL : null,
        originURL,
    };
};

const urlToMatch = function(urls, matchAboutBlank, matchOriginAsFallback = false) {
    if ( matchOriginAsFallback && urls.originURL !== null ) { return urls.originURL; }
    if ( urls.url !== null ) { return urls.url; }
    return matchAboutBlank ? urls.aboutBlankURL : null;
};

// Script results reach the caller structured-cloned, as in Firefox; a
// Promise's, once settled.
const resultOf = function(frame, value) {
    if ( typeof value === 'function' || typeof value === 'symbol' ) {
        throw new ExtensionError(NOT_CLONEABLE);
    }
    const waived = Cu.waiveXrays(value);
    if ( waived !== null && typeof waived === 'object' && typeof waived.then === 'function' ) {
        return frame.awaitPage(value);
    }
    try {
        return frame.cloneIn(value);
    } catch {
        throw new ExtensionError(NOT_CLONEABLE);
    }
};

// An agent-level sheet parsed once, which documents then share: added to
// each as it is (see ContentContext.addSheet()). Gecko's RuleProcessorCache
// files its rules once for all the documents whose agent sheets are the same
// list -- not at the user level, whose list differs from site to site (uBO's
// own filters of each).
// Read from a blob: URL, revoked once read: a data: URL would keep the text
// twice more for as long as the sheet lives, in its URI's spec and in ours
// (uBO's generic filters: about 1 MB). Removed by its URI object (`sheetURI`):
// a blob: URI made after the revocation lacks the blob's principal, and
// Gecko's sheet lookup then finds no equal URI.
const agentSheetOf = function(css) {
    const uri = URL.createObjectURL(new Blob([ css ], { type: 'text/css;charset=utf-8' }));
    const service = Cc['@mozilla.org/content/style-sheet-service;1']
        .getService(Ci.nsIStyleSheetService);
    try {
        const sheetURI = Services.io.newURI(uri, null, null);
        return {
            uri,
            sheetURI,
            type: AGENT_SHEET,
            object: service.preloadSheet(sheetURI, service.AGENT_SHEET),
        };
    } finally {
        URL.revokeObjectURL(uri);
    }
};

// Undoes ContentContext.addSheet().
const removeSheetFrom = function(utils, sheet) {
    if ( sheet.sheetURI !== undefined ) {
        utils.removeSheet(sheet.sheetURI, sheet.type);
    } else {
        utils.removeSheetUsingURIString(sheet.uri, sheet.type);
    }
};

/******************************************************************************/

// Sheets which all documents share (browser.uxp.registerSheet(), not
// WebExtension API): agent sheets (see agentSheetOf()). uBO's generic
// filters, 13,000 selectors and more: given by their text, they would be
// parsed and filed for each document (and at the user level, filed for each
// even as one object: 3 MB a document).
//
// A sheet is known by a name, a CSS comment, which insertCSS() and
// removeCSS() take as their `code`: it stands for the sheet wherever uBO
// passes the text of one around.
//
// That documents share the rules Gecko files from the sheets, and not only
// the sheets, is the engine's own doing (RuleProcessorCache: documents
// whose agent sheets are the same objects share one rule processor), which
// a future UXP may change: each document would then file them on its own,
// 3 MB each. Checked once a session, a while after the first sheet is
// registered: two blank frames of our own (in the background page's host
// document, see BackgroundPage in Extension.jsm) are given the sheet, and
// Gecko tells whether they share their rules
// (nsIDOMWindowUtils.hasRuleProcessorUsedByMultipleStyleSets(), there for
// its own tests): about 12 ms. Not pages: theirs differ in their agent
// sheets (an inline SVG or MathML adds one, other add-ons may add theirs),
// and then don't share, as they shouldn't. Not shared: the extension is
// told (browser.uxp.onSheetsNotShared), and uBO stops using shared sheets.
// The check not there any more: nothing changes.

const SHARING_CHECK_DELAY = 10000;

const SharedSheets = class {
    constructor(scripts) {
        this.scripts = scripts;
        this.sheets = new Map();
        this.retired = new Set();
        this.serial = 0;
        // null until checked: 'shared', 'not shared', or why it couldn't
        // tell.
        this.verdict = null;
        this.checkTimer = null;
        this.onNotShared = new EventManager('uxp.onSheetsNotShared');
    }

    stop() {
        if ( this.checkTimer === null ) { return; }
        clearTimeout(this.checkTimer);
        this.checkTimer = null;
    }

    register(css) {
        if ( typeof css !== 'string' ) {
            throw new ExtensionError('Missing style sheet text');
        }
        const name = `/* shared sheet ${++this.serial} */`;
        this.sheets.set(name, agentSheetOf(name + css));
        this.forgetRetired();
        this.checkSoon();
        return name;
    }

    // Documents keep the sheet they have, and can still be told to remove it
    // (or to add it back) by its name, until none has it.
    unregister(name) {
        if ( this.sheets.has(name) === false ) { return; }
        this.retired.add(name);
        this.forgetRetired();
    }

    forgetRetired() {
        if ( this.retired.size === 0 ) { return; }
        const held = this.scripts.sheetsInUse();
        for ( const name of this.retired ) {
            if ( held.has(this.sheets.get(name)) ) { continue; }
            this.retired.delete(name);
            this.sheets.delete(name);
        }
    }

    get(name) {
        return this.sheets.get(name);
    }

    checkSoon() {
        if ( this.verdict !== null || this.checkTimer !== null ) { return; }
        this.checkTimer = setTimeout(( ) => {
            this.checkTimer = null;
            this.verdict = this.checkSharing();
            if ( this.verdict !== 'not shared' ) { return; }
            Cu.reportError('This browser does not share style rules between pages: generic cosmetic filters now go to each page in its own sheet');
            this.onNotShared.fire();
        }, SHARING_CHECK_DELAY);
    }

    checkSharing() {
        const sheet = this.sheets.values().next().value;
        const { background } = this.scripts.extension;
        const host = background !== null && background.windowless !== null
            ? background.windowless.document
            : null;
        if ( sheet === undefined || host === null ) { return 'nothing to check with'; }
        const frames = [];
        try {
            for ( let i = 0; i < 2; i++ ) {
                const frame = host.createElementNS(XUL_NS, 'iframe');
                frame.setAttribute('type', 'content');
                frame.setAttribute('src', 'about:blank');
                host.documentElement.appendChild(frame);
                frames.push(frame);
            }
            const utils = frames.map(frame => windowUtilsOf(frame.contentWindow));
            for ( const u of utils ) { u.addSheet(sheet.object, sheet.type); }
            return utils[0].hasRuleProcessorUsedByMultipleStyleSets(AGENT_SHEET)
                ? 'shared'
                : 'not shared';
        } catch (ex) {
            return String(ex);
        } finally {
            for ( const frame of frames ) { frame.remove(); }
        }
    }
};

/******************************************************************************/

// Script and style sheet sources: { code } or { file }, the latter resolved
// against the caller's URL, and read from the package once.

const Sources = class {
    constructor(extension) {
        this.extension = extension;
        this.files = new Map();
    }

    resolve(entry, baseURL) {
        const isObject = entry !== null && typeof entry === 'object';
        const hasCode = isObject && typeof entry.code === 'string';
        const hasFile = isObject && typeof entry.file === 'string';
        if ( hasCode === hasFile ) {
            throw new ExtensionError('Exactly one of code and file must be specified');
        }
        if ( hasCode ) {
            return { code: entry.code, url: baseURL };
        }
        let url = '';
        try {
            url = Services.io.newURI(entry.file, null, Services.io.newURI(baseURL, null, null)).spec;
        } catch {
        }
        if ( this.extension.isOwnURL(url) === false ) {
            throw new ExtensionError(`Files to be injected must be within the extension: ${entry.file}`);
        }
        const path = url.slice(this.extension.origin.length + 1).replace(/[?#].*$/, '');
        return { path: decodeURIComponent(path), url };
    }

    textOf(source) {
        if ( source.code !== undefined ) { return source.code; }
        let text = this.files.get(source.path);
        if ( text === undefined ) {
            try {
                text = this.extension.readPackageFile(source.path);
            } catch {
                throw new ExtensionError(`Unable to load ${source.url}`);
            }
            this.files.set(source.path, text);
        }
        return text;
    }

    sheetOf(source, type) {
        return {
            uri: `data:text/css;charset=utf-8,${encodeURIComponent(this.textOf(source))}`,
            type,
        };
    }
};

/******************************************************************************/

// MAIN-world scripts run in the page's own global, as in Firefox, whatever
// the page's CSP. UXP gives chrome code one way there (no evalInWindow, no
// compileScript): the subscript loader, which compiles a script in its
// target's global, but loads local URLs only -- not data: nor blob:. So
// each script's text is written once to a temporary folder, which a chrome
// package of its own maps: the page sees chrome://<package>/content/<n>.js
// in stack traces, not a local path nor this add-on's name, and pages
// cannot load chrome: URLs. A file lasts while a content script holds it.
// Its first read starts as it is written, off the main thread: a file's
// first open costs ~50 ms per 100 KB on Windows (antivirus scanning), its
// next ones ~6 ms, as much as compiling the code in an inline <script>.

const writeTextFile = function(file, text) {
    const stream = Cc['@mozilla.org/network/file-output-stream;1']
        .createInstance(Ci.nsIFileOutputStream);
    // PR_WRONLY | PR_CREATE_FILE | PR_TRUNCATE
    stream.init(file, 0x02 | 0x08 | 0x20, 0o600, 0);
    const converter = Cc['@mozilla.org/intl/converter-output-stream;1']
        .createInstance(Ci.nsIConverterOutputStream);
    converter.init(stream, 'UTF-8', 0, 0);
    try {
        converter.writeString(text);
    } finally {
        converter.close();
    }
};

// A text's SHA-256, of the UTF-8 written to its file: what a file is known
// by, so that the text itself doesn't stay in memory as long as the file.
const digestOf = function(text) {
    const converter = Cc['@mozilla.org/intl/scriptableunicodeconverter']
        .createInstance(Ci.nsIScriptableUnicodeConverter);
    converter.charset = 'UTF-8';
    const hash = Cc['@mozilla.org/security/hash;1'].createInstance(Ci.nsICryptoHash);
    hash.init(Ci.nsICryptoHash.SHA256);
    // PR_UINT32_MAX: all of the stream.
    hash.updateFromStream(converter.convertToInputStream(text), 0xFFFFFFFF);
    return hash.finish(true);
};

const PageScripts = class {
    constructor() {
        this.dir = null;
        // By the digest of its text: { digest, file, number, url, holders }
        this.entries = new Map();
        this.numbers = new Set();
        // The browser quitting doesn't stop the runtime (see
        // Extension.onAppShutdown()): the folder goes then too, not left
        // after each session.
        this.onQuit = { observe: ( ) => { this.stop(); } };
    }

    // The folder and its package, made when first needed: in the profile,
    // not the temporary folder, which may be emptied while the browser
    // runs; what a browser which crashed left there goes first.
    // A page can read a script's address (the stack of an Error made as the
    // script calls it), and the same script runs on many sites: nothing in
    // it is of this browser or this session, or sites could tell by it that
    // they have the same visitor.
    open() {
        if ( this.dir !== null ) { return this.dir; }
        const dir = Services.dirsvc.get('ProfLD', Ci.nsIFile);
        dir.append(`${NAME_PREFIX}-page-scripts`);
        try {
            if ( dir.exists() ) { dir.remove(true); }
        } catch {
        }
        dir.createUnique(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
        const manifest = dir.clone();
        manifest.append('chrome.manifest');
        writeTextFile(manifest, `content ${PAGE_SCRIPTS_PACKAGE} ./\n`);
        Components.manager.addBootstrappedManifestLocation(dir);
        this.dir = dir;
        Services.obs.addObserver(this.onQuit, 'profile-before-change', false);
        return dir;
    }

    // The file holding `text`, shared by all who hold it.
    acquire(text) {
        const digest = digestOf(text);
        let entry = this.entries.get(digest);
        if ( entry === undefined ) {
            const file = this.open().clone();
            let number = 1;
            while ( this.numbers.has(number) ) { number += 1; }
            file.append(`${number}.js`);
            writeTextFile(file, text);
            const url = `chrome://${PAGE_SCRIPTS_PACKAGE}/content/${number}.js`;
            entry = { digest, file, number, url, holders: 0 };
            this.entries.set(digest, entry);
            this.numbers.add(number);
            NetUtil.asyncFetch({ uri: entry.url, loadUsingSystemPrincipal: true }, stream => {
                try {
                    stream.close();
                } catch {
                }
            });
        }
        entry.holders += 1;
        return entry;
    }

    release(entry) {
        entry.holders -= 1;
        if ( entry.holders !== 0 || this.entries.get(entry.digest) !== entry ) { return; }
        this.entries.delete(entry.digest);
        try {
            entry.file.remove(false);
            this.numbers.delete(entry.number);
        } catch {
            // Still open for its first read: it goes with the folder.
        }
    }

    stop() {
        const { dir } = this;
        if ( dir === null ) { return; }
        this.dir = null;
        this.entries.clear();
        this.numbers.clear();
        Services.obs.removeObserver(this.onQuit, 'profile-before-change');
        try {
            Components.manager.removeBootstrappedManifestLocation(dir);
            dir.remove(true);
        } catch (ex) {
            Cu.reportError(ex);
        }
    }
};

/******************************************************************************/

// A content script: a manifest entry, or one registered at runtime.

const ContentScript = class {
    constructor(sources, details, baseURL) {
        const { matches } = details;
        if ( Array.isArray(matches) === false || matches.length === 0 ) {
            throw new ExtensionError('matches must be a non-empty array of match patterns');
        }
        this.matches = new MatchPattern(matches);
        this.excludeMatches = new MatchPattern(details.excludeMatches || []);
        this.includeGlobs = (details.includeGlobs || []).map(globToRegex);
        this.excludeGlobs = (details.excludeGlobs || []).map(globToRegex);
        this.js = (details.js || []).map(entry => sources.resolve(entry, baseURL));
        this.css = (details.css || []).map(entry => sources.resolve(entry, baseURL));
        this.allFrames = details.allFrames === true;
        this.matchAboutBlank = details.matchAboutBlank === true;
        this.matchOriginAsFallback = details.matchOriginAsFallback === true;
        this.runAt = checkRunAt(details.runAt);
        this.world = checkWorld(details.world);
        // A MAIN-world script's files, while it is registered (see
        // ContentScripts.register()): one PageScripts entry per source.
        this.pageFiles = null;
    }

    appliesTo(urls, isTop) {
        if ( isTop === false && this.allFrames === false ) { return false; }
        const url = urlToMatch(urls, this.matchAboutBlank, this.matchOriginAsFallback);
        if ( url === null || this.matches.matchesURL(url) === false ) { return false; }
        if ( this.excludeMatches.matchesURL(url) ) { return false; }
        const { href } = url;
        if ( this.includeGlobs.length !== 0 && this.includeGlobs.some(re => re.test(href)) === false ) {
            return false;
        }
        return this.excludeGlobs.some(re => re.test(href)) === false;
    }
};

/******************************************************************************/

// The content-script context of one document.

const ContentContext = class extends Context {
    constructor(extension, window) {
        const doc = window.document;
        const principal = doc.nodePrincipal;
        const ssm = Services.scriptSecurityManager;
        if ( ssm.isSystemPrincipal(principal) ) {
            throw new Error('Content scripts never run with the system principal');
        }
        // Firefox's own arrangement: the page's origin attributes (private
        // browsing, containers), with the add-on ID.
        const attrs = principal.originAttributes;
        attrs.addonId = extension.id;
        const sandbox = Cu.Sandbox([
            principal,
            ssm.createCodebasePrincipal(extension.baseURI, attrs),
        ], {
            sandboxName: `${extension.id} content script`,
            // Errors are reported to the page's web console.
            metadata: {
                'inner-window-id': windowUtilsOf(window).currentInnerWindowID,
                addonId: extension.id,
            },
            sandboxPrototype: window,
            sameZoneAs: window,
            wantXrays: true,
            isWebExtensionContentScript: true,
            wantExportHelpers: true,
            wantGlobalProperties: [ 'XMLHttpRequest', 'fetch' ],
            originAttributes: attrs,
        });
        super(extension, window, 'content_script', sandbox);
        this.sandbox = sandbox;
        this.document = doc;
        this.sheets = [];
        this.waiting = [];
        this.readyListener = null;
        // The declared and registered scripts were run (see onNewDocument()).
        this.scriptsRun = false;
    }

    // Its document is shown: not navigated away from, nor in the bfcache.
    get isCurrent() {
        return this.unloaded === false && this.window.document === this.document;
    }

    evaluate(text, filename) {
        return Cu.evalInSandbox(text, this.sandbox, 'latest', filename, 1);
    }

    // A script of the MAIN world, from its file (see PageScripts): in the
    // page's own global, exactly as the page's own code -- the page's
    // builtins, `globalThis` the window -- leaving nothing in its DOM.
    evaluateInPage(url) {
        Services.scriptloader.loadSubScriptWithOptions(url, {
            target: this.window,
            charset: 'UTF-8',
            ignoreCache: true,
        });
    }

    reached(runAt) {
        if ( runAt === 'document_start' ) { return true; }
        const state = this.document.readyState;
        return runAt === 'document_end' ? state !== 'loading' : state === 'complete';
    }

    // Calls `run` once the document has reached `runAt`: right away if it
    // has, else from its readystatechange event (system group: the page
    // cannot stop it). `cancel` is called instead if the context unloads.
    whenReached(runAt, run, cancel = null) {
        if ( this.reached(runAt) ) {
            run();
            return;
        }
        this.waiting.push({ runAt, run, cancel });
        if ( this.readyListener !== null ) { return; }
        this.readyListener = ( ) => { this.onReadyStateChange(); };
        Services.els.addSystemEventListener(this.document, 'readystatechange', this.readyListener, false);
    }

    onReadyStateChange() {
        if ( this.unloaded ) { return; }
        const due = this.waiting.filter(w => this.reached(w.runAt));
        if ( due.length === 0 ) { return; }
        this.waiting = this.waiting.filter(w => due.includes(w) === false);
        if ( this.waiting.length === 0 ) {
            this.stopWaiting();
        }
        for ( const { run } of due ) {
            try {
                run();
            } catch (ex) {
                Cu.reportError(ex);
            }
        }
    }

    stopWaiting() {
        if ( this.readyListener === null ) { return; }
        Services.els.removeSystemEventListener(this.document, 'readystatechange', this.readyListener, false);
        this.readyListener = null;
    }

    // A document loads a given sheet once; insertions of the same sheet
    // are counted, and the last removal unloads it. A sheet parsed
    // beforehand (agentSheetOf()) is added as it is; Gecko refuses it if the
    // document has it already, from a context of the document before this
    // one (document.open() makes a new one).
    hasSheet(sheet) {
        return this.sheets.some(s => s.uri === sheet.uri && s.type === sheet.type);
    }

    addSheet(sheet) {
        if ( this.hasSheet(sheet) === false ) {
            const utils = windowUtilsOf(this.window);
            if ( sheet.object === undefined ) {
                utils.loadSheetUsingURIString(sheet.uri, sheet.type);
            } else {
                try {
                    utils.addSheet(sheet.object, sheet.type);
                } catch (ex) {
                    if ( ex.result !== Cr.NS_ERROR_INVALID_ARG ) { throw ex; }
                }
            }
        }
        this.sheets.push(sheet);
    }

    removeSheet(sheet) {
        const i = this.sheets.findIndex(s => s.uri === sheet.uri && s.type === sheet.type);
        if ( i === -1 ) { return; }
        this.sheets.splice(i, 1);
        if ( this.hasSheet(sheet) ) { return; }
        removeSheetFrom(windowUtilsOf(this.window), sheet);
    }

    unload() {
        if ( this.unloaded ) { return; }
        const { window, sandbox, waiting, sheets } = this;
        let shown = false;
        try {
            shown = this.isCurrent &&
                windowUtilsOf(window).currentInnerWindowID === this.innerWindowID;
        } catch {
        }
        this.stopWaiting();
        this.waiting = [];
        this.sheets = [];
        super.unload();
        for ( const { cancel } of waiting ) {
            if ( cancel !== null ) { cancel(); }
        }
        // The extension went away while the document is still shown (it
        // was disabled): leave nothing of it in the page.
        if ( shown ) {
            const utils = windowUtilsOf(window);
            for ( const sheet of new Map(sheets.map(s => [ `${s.type}${s.uri}`, s ])).values() ) {
                try {
                    removeSheetFrom(utils, sheet);
                } catch {
                }
            }
        }
        Cu.nukeSandbox(sandbox);
    }
};

/******************************************************************************/

// browser.uxp.onElementLoad, not WebExtension API: a page's element starts
// loading what it shows (img, iframe, object, embed, video, audio), as
// Extension.jsm's content policy hears before the request exists. A
// listener answering { collapse: true } has the element hidden there and
// then, before it is painted: uBO answers whether it will block the
// request. Its own collapser (domCollapser in contentscript.js) only hears
// of a blocked element from its error event, then asks the background page,
// and the empty box shows until the answer comes: 0.4-0.8 s on a busy page,
// where each message may wait for a slice of the HTML parser.
//
// The rule which hides them is a sheet in every document of a content script
// from its start while the extension listens: added then, it restyles a
// document which has nothing yet. At the user level, as uBO's own filters:
// documents keep the same list of agent sheets, which the engine needs to
// share them (agentSheetOf()). An element is hidden by an attribute of a
// random name, as uBO's collapser does, but each document's own: one for the
// session told sites that they have the same visitor. It is shown again if
// it then loads something which isn't to be hidden. Attributes are set in a
// microtask: not while Gecko is in the middle of starting a load, and before
// anything paints.
//
// An image takes a load of the same URL already under way in its document,
// and then Gecko asks no policy about it: the HTML parser loads images
// ahead, as their document's (preloads), before it makes their elements
// or while it waits for a script. So a document's own image loads are
// asked about too while it is parsed, and images of a URL to hide are
// looked for in the document, then among the elements the parser adds:
// a mutation observer says when, and those after the last one looked at are
// new; all of them once it is done. Its records aren't read: one per node
// the parser adds, each read through wrappers from here, they made a
// 4,000-element page parse 3 times slower.
//
// browser.uxp.onBeforeLoad, the same for scripts and style sheets: a
// listener answering { cancel: true } has the load refused (see refuses()),
// and then the request is never made. uBO answers so for what it blocks
// outright. Made and blocked, a script's request holds the HTML parser
// until the request's end is reported back, each step behind the page's
// other tasks: on a test page, 3-4 ms a script, up to 13-19 ms one load in
// ten; refused, under 1 ms. Gecko also makes a second request for a script
// whose preload failed.
//
// Gecko checks a load more than once (a frame's from its docshell, then
// from its channel; an image's from the image loader, then from its
// channel; a style sheet's from its loader, then from its channel; a script
// preloaded, then for its element): a document's answers are kept by URL,
// and the listeners hear of each load once, until filtering changes (see
// forget()). A listener's Promise cannot be waited for.

// Answers kept per document: a page which keeps loading new images (a
// counter, an endless list) would have them grow with no end.
const ELEMENT_ANSWERS_MAX = 500;

const ElementLoads = class {
    constructor(extension, scripts) {
        this.extension = extension;
        this.scripts = scripts;
        this.onElementLoad = new EventManager('uxp.onElementLoad');
        this.uuids = Cc['@mozilla.org/uuid-generator;1'].getService(Ci.nsIUUIDGenerator);
        // document -> the attribute which hides its elements
        this.attributes = new WeakMap();
        // element -> { url, collapse }: the last load it was asked about
        this.elements = new WeakMap();
        // document -> { answers, epoch, hidden, scanning, watched } (see
        // stateOf())
        this.documents = new WeakMap();
        // Answers kept from before the last forget() are dropped.
        this.answersEpoch = 0;
        // The elements whose loads of a type uBO collapses (domCollapser):
        // not a video for its poster image.
        const p = Ci.nsIContentPolicy;
        this.tagsByType = new Map([
            [ p.TYPE_IMAGE, new Set([ 'img' ]) ],
            [ p.TYPE_IMAGESET, new Set([ 'img' ]) ],
            [ p.TYPE_MEDIA, new Set([ 'audio', 'video' ]) ],
            [ p.TYPE_OBJECT, new Set([ 'embed', 'object' ]) ],
            [ p.TYPE_SUBDOCUMENT, new Set([ 'iframe' ]) ],
        ]);
        this.imageTypes = new Set([ p.TYPE_IMAGE, p.TYPE_IMAGESET ]);
        this.tags = new Set();
        for ( const tags of this.tagsByType.values() ) {
            for ( const tag of tags ) { this.tags.add(tag); }
        }
        this.onBeforeLoad = new EventManager('uxp.onBeforeLoad');
        this.refusableTypes = new Set([ p.TYPE_SCRIPT, p.TYPE_STYLESHEET ]);
    }

    // The content policy asks for each load.
    watches(policyType) {
        return this.tagsByType.has(policyType) && this.onElementLoad.hasListeners;
    }

    refusable(policyType) {
        return this.refusableTypes.has(policyType) && this.onBeforeLoad.hasListeners;
    }

    // Whether the content policy is to refuse a load of a script or style
    // sheet, for an element of a document in a tab, or for the document
    // itself (a preload, an @import). A page which listens to the element's
    // error event may count on hearing of it before the parser goes on, as
    // on Firefox: its request is made and blocked, as it was. Refused, the
    // error event comes a task later.
    refuses(policyType, location, requestOrigin, node, requestPrincipal) {
        if ( node === null ) { return false; }
        if ( location.schemeIs('http') === false && location.schemeIs('https') === false ) { return false; }
        let doc;
        if ( node.nodeType === 9 ) {
            doc = node;
        } else if ( node.nodeType === 1 ) {
            if ( Services.els.hasListenersFor(node, 'error') ) { return false; }
            doc = node.ownerDocument;
        } else {
            return false;
        }
        return this.answerOf(doc, policyType, location, requestOrigin, node, requestPrincipal) === true;
    }

    // A new document of a content script.
    prepare(context) {
        if ( this.onElementLoad.hasListeners === false ) { return; }
        const uuid = this.uuids.generateUUID().toString();
        const attribute = `u${uuid.replace(/[^0-9a-f]/g, '').slice(0, 12)}`;
        const selectors = Array.from(this.tags, tag => `${tag}[${attribute}]`);
        context.addSheet({
            uri: `data:text/css,${selectors.join(',')}{display:none!important}`,
            type: USER_SHEET,
        });
        this.attributes.set(context.document, attribute);
    }

    onLoad(policyType, location, requestOrigin, node, requestPrincipal) {
        if ( node === null ) { return; }
        if ( location.schemeIs('http') === false && location.schemeIs('https') === false ) { return; }
        if ( node.nodeType === 1 ) {
            this.onElement(policyType, location, requestOrigin, node, requestPrincipal);
            return;
        }
        // The document's own: an image the parser loads ahead, or one of its
        // style sheets'.
        if ( node.nodeType !== 9 || this.imageTypes.has(policyType) === false ) { return; }
        if ( node.readyState !== 'loading' || this.mayHide(node) === false ) { return; }
        const collapse = this.answerOf(node, policyType, location, requestOrigin, node, requestPrincipal);
        if ( collapse === true ) {
            this.hideImages(node, location.spec);
        }
    }

    onElement(policyType, location, requestOrigin, element, requestPrincipal) {
        if ( this.tagsByType.get(policyType).has(element.localName) === false ) { return; }
        const url = location.spec;
        const known = this.elements.get(element);
        if ( known !== undefined && known.url === url ) { return; }
        const doc = element.ownerDocument;
        if ( this.mayHide(doc) === false ) { return; }
        const collapse = this.answerOf(doc, policyType, location, requestOrigin, element, requestPrincipal);
        if ( collapse === undefined ) { return; }
        this.elements.set(element, { url, collapse });
        if ( collapse !== (known !== undefined && known.collapse) ) {
            dispatchSoon(( ) => {
                const last = this.elements.get(element);
                if ( last === undefined || last.url !== url ) { return; }
                this.mark(element, collapse);
            });
        }
        // Other images of the URL take this load.
        if ( collapse && this.imageTypes.has(policyType) ) {
            this.hideImages(doc, url);
        }
    }

    // The document has our sheet, or it will: its content-script context
    // comes with its first element.
    mayHide(doc) {
        const win = doc.defaultView;
        if ( win === null ) { return false; }
        const context = this.scripts.existingContext(win);
        if ( context === null ) { return doc.documentElement === null; }
        return context.document === doc && this.attributes.has(doc);
    }

    stateOf(doc) {
        let state = this.documents.get(doc);
        if ( state === undefined ) {
            state = {
                answers: new Map(),     // "type url" -> collapse
                epoch: this.answersEpoch,
                hidden: new Set(),      // the URLs of images to hide
                scanning: false,
                watched: false,         // the parser's images (watchParser())
            };
            this.documents.set(doc, state);
        }
        return state;
    }

    // The listeners' answer for a load of the document: whether to hide its
    // element, or to refuse it; undefined if the document isn't in a tab. A
    // frame's own window isn't asked for: Gecko would make it for us (see
    // policyLoadOf()).
    answerOf(doc, policyType, location, requestOrigin, node, requestPrincipal) {
        const key = `${policyType} ${location.spec}`;
        const known = this.documents.get(doc);
        if (
            known !== undefined &&
            known.epoch === this.answersEpoch &&
            known.answers.has(key)
        ) {
            return known.answers.get(key);
        }
        const { webRequest } = this.extension;
        if ( webRequest === null ) { return; }
        const { details } = webRequest.policyLoadOf(
            policyType, location, requestOrigin, node, requestPrincipal,
            { frameWindow: false }
        );
        if ( details.tabId === -1 ) { return; }
        const answer = this.refusableTypes.has(policyType)
            ? this.ask(this.onBeforeLoad, details, 'cancel')
            : this.ask(this.onElementLoad, details, 'collapse');
        const state = this.stateOf(doc);
        if ( state.epoch !== this.answersEpoch || state.answers.size >= ELEMENT_ANSWERS_MAX ) {
            state.answers.clear();
            state.epoch = this.answersEpoch;
        }
        state.answers.set(key, answer);
        return answer;
    }

    // uBO's filtering changed: what the documents load next is asked about
    // again.
    forget() {
        this.answersEpoch += 1;
    }

    ask(event, details, field) {
        return event.fire(details).some(({ context, value }) => {
            if ( value === null || typeof value !== 'object' ) { return false; }
            try {
                return context.cloneIn(value)[field] === true;
            } catch {
            }
            return false;
        });
    }

    // The document's images of the URL: those it has, and those the parser
    // adds until it is done.
    hideImages(doc, url) {
        const state = this.stateOf(doc);
        if ( state.hidden.has(url) ) { return; }
        state.hidden.add(url);
        if ( state.scanning === false ) {
            state.scanning = true;
            dispatchSoon(( ) => {
                state.scanning = false;
                for ( const image of doc.images ) {
                    this.hideImage(image, state);
                }
            });
        }
        if ( state.watched === false && doc.readyState === 'loading' ) {
            this.watchParser(doc, state);
        }
    }

    hideImage(image, state) {
        const url = image.src;
        if ( state.hidden.has(url) === false ) { return; }
        const known = this.elements.get(image);
        if ( known !== undefined && known.url === url ) { return; }
        this.elements.set(image, { url, collapse: true });
        this.mark(image, true);
    }

    // The parser adds elements in document order: the images after the
    // last one looked at are new, but for those a page's script put before
    // it, which the last look, at DOMContentLoaded, goes over them all for.
    watchParser(doc, state) {
        state.watched = true;
        let seen = 0;
        const look = from => {
            const images = doc.images;
            for ( let i = from; i < images.length; i++ ) {
                this.hideImage(images[i], state);
            }
            seen = images.length;
        };
        const observer = new doc.defaultView.MutationObserver(( ) => { look(seen); });
        observer.observe(doc, { childList: true, subtree: true });
        const done = ev => {
            if ( ev.isTrusted === false ) { return; }
            Services.els.removeSystemEventListener(doc, 'DOMContentLoaded', done, false);
            observer.disconnect();
            look(0);
        };
        Services.els.addSystemEventListener(doc, 'DOMContentLoaded', done, false);
    }

    mark(element, collapse) {
        const attribute = this.attributes.get(element.ownerDocument);
        if ( attribute === undefined ) { return; }
        if ( collapse ) {
            element.setAttribute(attribute, '');
        } else {
            element.removeAttribute(attribute);
        }
    }
};

/******************************************************************************/

// browser.uxp.stopScripts(), not WebExtension API: script filters which don't
// hold the page back. uBO's HTML filters (##^) take elements out of a page's
// HTML, which uBO collects whole first (filterResponseData()): nothing of
// the page shows until its last byte has come. Most of them only take out an
// inline script by its text (##^script:has-text(...)). When a page's HTML
// filters are all of that kind, uBO asks instead, as the response starts
// (onHeadersReceived), that the request's document stop those scripts
// itself: Gecko tells a document's listeners before it runs a script
// (beforescriptexecute), and they may cancel it.
//
// The document is known by its channel, before it has any script: its
// docShell's current channel when its root element goes in. Its window gets
// the listener before the page gets any; a script stopped is taken out of
// the page, as from the HTML, and the page's listeners never hear of it.
// Scripts which never run (JSON data, templates) fire no event: while the
// parser works, a mutation observer takes them out, its callback run before
// the parser runs the next script (a microtask checkpoint). It looks at the
// scripts it hasn't seen, not at what was added: a page of 5,000 elements
// took 1.2 s longer to load when it did. Not those which run: one taken out
// then still runs, its event no longer heard from the window. Scripts which
// the page adds later are stopped too, which HTML filters can't do.
//
// The page's listeners read only their closure: the runtime's `control`
// tells them that it has stopped (see `dispatch` in Extension.jsm).

// The types of script which Gecko runs (nsContentUtils::IsJavascriptMIMEType()
// and modules), parameters left out; a `language` attribute, without a type,
// is one of them after `text/`.
const SCRIPT_TYPES = new Set([
    'application/ecmascript', 'application/javascript',
    'application/x-ecmascript', 'application/x-javascript',
    'text/ecmascript', 'text/javascript', 'text/javascript1.0',
    'text/javascript1.1', 'text/javascript1.2', 'text/javascript1.3',
    'text/javascript1.4', 'text/javascript1.5', 'text/javascript1.6',
    'text/javascript1.7', 'text/javascript1.8', 'text/jscript',
    'text/livescript', 'text/x-ecmascript', 'text/x-javascript', 'module',
]);

const scriptRuns = function(script) {
    const type = script.getAttribute('type');
    if ( type !== null ) {
        const name = type.replace(/;.*$/, '').trim().toLowerCase();
        return name === '' || SCRIPT_TYPES.has(name);
    }
    const language = script.getAttribute('language');
    if ( language === null || language === '' ) { return true; }
    return SCRIPT_TYPES.has(`text/${language.trim().toLowerCase()}`);
};

const ScriptStops = class {
    constructor() {
        this.control = { running: true };
        // { channel, tests, time }: the documents to come
        this.pending = [];
    }

    // `filters`: [ { selector, needles: [ { source, flags } ] } ]: a script
    // which matches a filter's selector and all of its needles is stopped.
    // False if the channel's document can't be told to.
    expect(channel, filters, doc) {
        if ( 'onbeforescriptexecute' in doc === false ) { return false; }
        if ( (channel.loadFlags & Ci.nsIChannel.LOAD_DOCUMENT_URI) === 0 ) { return false; }
        const tests = [];
        try {
            for ( const { selector, needles } of filters ) {
                doc.createElement('script').matches(selector);
                tests.push({
                    selector: String(selector),
                    needles: needles.map(({ source, flags }) => new RegExp(source, flags)),
                });
            }
        } catch {
            return false;
        }
        if ( tests.length === 0 ) { return false; }
        this.prune();
        this.pending.push({ channel, tests, time: Date.now() });
        return true;
    }

    // Requests which made no document (a download, an error, a load stopped
    // before its response) are forgotten a minute after their response.
    prune() {
        const now = Date.now();
        this.pending = this.pending.filter(({ channel, time }) => {
            if ( now - time < 60000 ) { return true; }
            try {
                return channel.isPending();
            } catch {
            }
            return false;
        });
    }

    onNewDocument(win) {
        if ( this.pending.length === 0 ) { return; }
        let channel = null;
        try {
            channel = win.QueryInterface(Ci.nsIInterfaceRequestor)
                .getInterface(Ci.nsIWebNavigation)
                .QueryInterface(Ci.nsIDocShell)
                .currentDocumentChannel;
        } catch {
        }
        const i = channel !== null
            ? this.pending.findIndex(p => p.channel === channel)
            : -1;
        if ( i === -1 ) { return; }
        const { tests } = this.pending[i];
        this.pending.splice(i, 1);
        // Whatever happens, the document's content scripts come next.
        try {
            this.install(win, tests);
        } catch (ex) {
            Cu.reportError(ex);
        }
    }

    install(win, tests) {
        const { control } = this;
        const matches = node => {
            try {
                let text;
                for ( const { selector, needles } of tests ) {
                    if ( node.matches(selector) === false ) { continue; }
                    text ??= node.textContent;
                    if ( needles.every(needle => needle.test(text)) ) { return true; }
                }
            } catch {
            }
            return false;
        };
        win.addEventListener('beforescriptexecute', ev => {
            if ( control.running === false ) { return; }
            const script = ev.target;
            if ( matches(script) === false ) { return; }
            ev.preventDefault();
            ev.stopImmediatePropagation();
            script.remove();
        }, true);
        // The parser adds scripts after those it has: the new ones are last.
        // A script is done once something follows it; until then, its text
        // may come in parts.
        const scripts = win.document.getElementsByTagName('script');
        const known = new WeakSet();
        const parsed = ( ) => {
            if ( control.running === false ) { return; }
            for ( let i = scripts.length - 1; i >= 0; i-- ) {
                const script = scripts[i];
                if ( known.has(script) ) { break; }
                if ( scriptRuns(script) ) {
                    known.add(script);
                } else if ( matches(script) ) {
                    script.remove();
                } else if ( script.nextSibling !== null ) {
                    known.add(script);
                }
            }
        };
        // The records aren't read: a page adds many nodes, which would each
        // cost.
        const observer = new win.MutationObserver(parsed);
        observer.observe(win.document, { childList: true, subtree: true });
        const done = ev => {
            if ( ev.isTrusted === false ) { return; }
            win.removeEventListener('DOMContentLoaded', done, true);
            parsed();
            observer.disconnect();
        };
        win.addEventListener('DOMContentLoaded', done, true);
    }

    stop() {
        this.control.running = false;
        this.pending = [];
    }
};

/******************************************************************************/

// browser.uxp.onDocumentStart, not WebExtension API: a document of a tab, of
// an http(s) or blob: address, starts -- its root element is in, none of
// its own scripts has run. Listeners get { url, topURL }: the document's
// address (a blob:'s origin), and for a frame its top page's (or its
// origin's); and may answer with scripts for that document alone:
// { key, code }, where code() gives { isolated, main }, code for the
// content-script sandbox and for the page's own global, which run after the
// declared content scripts and before the registered ones. uBO gives each
// document the scriptlets which apply to it (uxp-scriptlets.js), instead of
// registering per site all those which may.
//
// The code of a key is asked for once, there and then, and kept, the most
// recently used last: a listener answers the same key for the same code,
// many documents get the same, and the listener keeps no copy of the code
// for when a key comes back. About:blank and srcdoc documents get nothing:
// scriptlets never run in them (their location's origin is "null").

const DOCUMENT_SCRIPTS_MAX = 32;

const DocumentScripts = class {
    constructor(scripts) {
        this.scripts = scripts;
        this.onDocumentStart = new EventManager('uxp.onDocumentStart', {
            onLastListener: ( ) => { this.forget(); },
        });
        // key -> { isolated, page, url }
        this.known = new Map();
    }

    // The address listeners are told of a document, if they are asked.
    urlOf(urls) {
        if ( this.onDocumentStart.hasListeners === false ) { return null; }
        let url = urls.url;
        if ( url !== null && url.protocol === 'blob:' ) { url = urls.originURL; }
        if ( url === null || /^https?:$/.test(url.protocol) === false ) { return null; }
        return url;
    }

    // The scripts the listeners give the window's new document.
    ask(win, url, isTop) {
        const details = { url: url.href, topURL: null };
        if ( isTop === false ) {
            try {
                const top = documentURLsOf(win.top.document);
                const topURL = top.url !== null && /^https?:$/.test(top.url.protocol)
                    ? top.url
                    : top.originURL;
                details.topURL = topURL !== null ? topURL.href : null;
            } catch (ex) {
                Cu.reportError(ex);
            }
        }
        const out = [];
        for ( const { context, value } of this.onDocumentStart.fire(details) ) {
            try {
                const entry = this.entryOf(context, value);
                if ( entry !== null ) { out.push(entry); }
            } catch (ex) {
                Cu.reportError(ex);
            }
        }
        return out;
    }

    // A listener's answer, read from its page: the code only for a key not
    // known yet.
    entryOf(context, value) {
        const answer = Cu.waiveXrays(value);
        if ( answer === null || typeof answer !== 'object' ) { return null; }
        const { key } = answer;
        if ( typeof key !== 'string' ) { return null; }
        let entry = this.known.get(key);
        if ( entry !== undefined ) {
            this.known.delete(key);
        } else {
            if ( typeof answer.code !== 'function' ) { return null; }
            const code = answer.code();
            if ( code === null || typeof code !== 'object' ) { return null; }
            const { isolated, main } = Cu.waiveXrays(code);
            entry = {
                isolated: typeof isolated === 'string' ? isolated : null,
                page: typeof main === 'string' ? this.scripts.pageScripts.acquire(main) : null,
                url: context.url,
            };
            if ( this.known.size >= DOCUMENT_SCRIPTS_MAX ) {
                this.release(this.known.keys().next().value);
            }
        }
        this.known.set(key, entry);
        return entry;
    }

    run(context, entries) {
        if ( entries.length === 0 ) { return; }
        context.whenReached('document_start', ( ) => {
            for ( const entry of entries ) {
                if ( context.unloaded ) { return; }
                try {
                    if ( entry.isolated !== null ) {
                        context.evaluate(entry.isolated, entry.url);
                    }
                    if ( entry.page !== null && entry.page.holders !== 0 ) {
                        context.evaluateInPage(entry.page.url);
                    }
                } catch (ex) {
                    Cu.reportError(ex);
                }
            }
        });
    }

    release(key) {
        const entry = this.known.get(key);
        if ( entry === undefined ) { return; }
        this.known.delete(key);
        if ( entry.page !== null ) {
            this.scripts.pageScripts.release(entry.page);
        }
    }

    forget() {
        for ( const key of Array.from(this.known.keys()) ) {
            this.release(key);
        }
    }

    stop() {
        this.known.clear();
    }
};

/******************************************************************************/

const ContentScripts = class {
    constructor(extension) {
        this.extension = extension;
        this.tracker = extension.tabTracker;
        this.messaging = extension.messaging;
        this.sources = new Sources(extension);
        this.sharedSheets = new SharedSheets(this);
        const root = extension.getURL('');
        this.declared = (extension.manifest.content_scripts || []).map(entry =>
            new ContentScript(this.sources, {
                matches: entry.matches,
                excludeMatches: entry.exclude_matches,
                includeGlobs: entry.include_globs,
                excludeGlobs: entry.exclude_globs,
                js: (entry.js || []).map(file => ({ file })),
                css: (entry.css || []).map(file => ({ file })),
                allFrames: entry.all_frames,
                matchAboutBlank: entry.match_about_blank,
                runAt: entry.run_at,
            }, root)
        );
        this.registered = new Set();
        this.pageScripts = new PageScripts();
        this.elementLoads = new ElementLoads(extension, this);
        this.scriptStops = new ScriptStops();
        this.documentScripts = new DocumentScripts(this);
        this.observer = {
            observe: (subject, topic) => { this.observe(subject, topic); },
        };
    }

    start() {
        for ( const topic of DOCUMENT_TOPICS ) {
            Services.obs.addObserver(this.observer, topic, false);
        }
    }

    stop() {
        for ( const topic of DOCUMENT_TOPICS ) {
            Services.obs.removeObserver(this.observer, topic);
        }
        this.sharedSheets.stop();
        this.registered.clear();
        this.documentScripts.stop();
        this.pageScripts.stop();
        this.scriptStops.stop();
    }

    observe(subject, topic) {
        try {
            switch ( topic ) {
            case 'document-element-inserted': {
                const win = subject.defaultView;
                if ( win !== null && win.document === subject ) {
                    this.scriptStops.onNewDocument(win);
                    this.onNewDocument(win, true);
                }
                break;
            }
            // Only an initial about:blank document has its elements already.
            case 'content-document-global-created': {
                const doc = subject.document;
                if ( doc !== null && doc.documentElement !== null ) {
                    this.onNewDocument(subject, false);
                }
                break;
            }
            // Just before DOMContentLoaded.
            case 'content-document-interactive': {
                const win = subject.defaultView;
                if ( win !== null && win.document === subject ) {
                    this.onNewDocument(win, false);
                }
                break;
            }
            default:
                break;
            }
        } catch (ex) {
            Cu.reportError(ex);
        }
    }

    /**************************************************************************/

    // Declared and registered scripts

    // A document gets them once. Its parser's notification starts it over
    // (see createContext()); the others catch documents which never get
    // that notification, and do nothing for those which already got their
    // scripts.
    onNewDocument(win, fromParser) {
        const urls = documentURLsOf(win.document);
        const isTop = win.top === win;
        const declared = this.declared.filter(script => script.appliesTo(urls, isTop));
        const registered = [];
        for ( const script of this.registered ) {
            if ( script.appliesTo(urls, isTop) ) { registered.push(script); }
        }
        const asked = this.documentScripts.urlOf(urls);
        if ( declared.length === 0 && registered.length === 0 && asked === null ) { return; }
        if ( this.isInTab(win) === false ) { return; }
        // An existing context without them was made by executeScript() & co.
        let context = fromParser ? null : this.existingContext(win);
        if ( context !== null && context.scriptsRun ) { return; }
        const given = asked !== null ? this.documentScripts.ask(win, asked, isTop) : [];
        if ( declared.length === 0 && registered.length === 0 && given.length === 0 ) { return; }
        if ( context === null ) {
            context = this.createContext(win);
        }
        context.scriptsRun = true;
        for ( const script of declared ) {
            this.runScript(context, script);
        }
        this.documentScripts.run(context, given);
        for ( const script of registered ) {
            this.runScript(context, script);
        }
    }

    // As in Firefox, only frames of tabs get content scripts.
    isInTab(win) {
        return this.tracker.tabForBrowser(this.tracker.browserForContentWindow(win)) !== null;
    }

    // Style sheets first, then scripts, in order; a script's error is
    // reported and does not stop the next one.
    runScript(context, script) {
        context.whenReached(script.runAt, ( ) => {
            for ( const source of script.css ) {
                if ( context.unloaded ) { return; }
                try {
                    context.addSheet(this.sources.sheetOf(source, AUTHOR_SHEET));
                } catch (ex) {
                    Cu.reportError(ex);
                }
            }
            for ( let i = 0; i < script.js.length; i++ ) {
                if ( context.unloaded ) { return; }
                try {
                    if ( script.world === 'MAIN' ) {
                        // Its file is gone if it was unregistered since.
                        const entry = script.pageFiles[i];
                        if ( entry.holders !== 0 ) {
                            context.evaluateInPage(entry.url);
                        }
                    } else {
                        const source = script.js[i];
                        context.evaluate(this.sources.textOf(source), source.url);
                    }
                } catch (ex) {
                    Cu.reportError(ex);
                }
            }
        });
    }

    /**************************************************************************/

    // Contexts

    // The content-script context of the window's current document, if any.
    existingContext(win) {
        const context = this.extension.contexts.get(windowUtilsOf(win).currentInnerWindowID);
        if ( context === undefined || context.isContentScript === false ) { return null; }
        return context.document === win.document ? context : null;
    }

    // A new context for the window's current document, replacing an older
    // one of the same window: the initial about:blank document's window is
    // reused by the first document loaded into it, and document.open()
    // starts a document over.
    createContext(win) {
        const innerWindowID = windowUtilsOf(win).currentInnerWindowID;
        this.extension.unloadContext(innerWindowID);
        const context = new ContentContext(this.extension, win);
        this.extension.contexts.set(innerWindowID, context);
        try {
            injectAPI(context, this.extension.buildAPI(context));
        } catch (ex) {
            this.extension.unloadContext(innerWindowID);
            throw ex;
        }
        try {
            this.elementLoads.prepare(context);
        } catch (ex) {
            Cu.reportError(ex);
        }
        return context;
    }

    contextFor(win) {
        return this.existingContext(win) || this.createContext(win);
    }

    /**************************************************************************/

    // tabs.executeScript(), insertCSS(), removeCSS()

    // May the extension's scripts run in the window's document?
    mayRunIn(win, matchAboutBlank) {
        const url = urlToMatch(documentURLsOf(win.document), matchAboutBlank);
        return url !== null && this.extension.hostPermissions.matchesURL(url);
    }

    // The top frame or details.frameId, plus with allFrames their
    // descendants the extension may access.
    targetsOf(tab, details) {
        const browser = tab.linkedBrowser;
        // Closed since tabInNextTask() found it: a microtask may run while
        // a tab is being removed.
        if ( !browser ) {
            throw new ExtensionError('The tab was closed');
        }
        let root = browser.contentWindow;
        const { frameId } = details;
        if ( typeof frameId === 'number' && frameId !== 0 ) {
            root = Services.wm.getOuterWindowWithId(frameId);
            if (
                !root || root.top === root ||
                this.tracker.browserForContentWindow(root) !== browser
            ) {
                throw new ExtensionError(`Frame not found, or missing host permission (frame ${frameId})`);
            }
        }
        const matchAboutBlank = details.matchAboutBlank === true;
        if ( !root || this.mayRunIn(root, matchAboutBlank) === false ) {
            throw new ExtensionError(NO_HOST_PERMISSION);
        }
        const out = [ root ];
        if ( details.allFrames === true ) {
            const walk = win => {
                for ( let i = 0; i < win.frames.length; i++ ) {
                    const frame = win.frames[i];
                    if ( this.mayRunIn(frame, matchAboutBlank) ) { out.push(frame); }
                    walk(frame);
                }
            };
            walk(root);
        }
        return out;
    }

    // Resolves with fn(context) once the window's document reaches `runAt`.
    whenFrameReached(win, runAt, fn) {
        return new Promise((resolve, reject) => {
            const frame = this.contextFor(win);
            frame.whenReached(runAt, ( ) => {
                try {
                    resolve(fn(frame));
                } catch (ex) {
                    reject(ex);
                }
            }, ( ) => {
                reject(new ExtensionError('The frame was unloaded before the script could run'));
            });
        });
    }

    // The tab is resolved when the call is made, and the call then runs as
    // a task of its own (or a microtask): by then the tab may be gone.
    async tabInNextTask(context, tabId, next = nextTask) {
        const id = this.tracker.getId(this.tracker.tabOrThrow(context, tabId).linkedBrowser);
        await next();
        const tab = this.tracker.tabById(id);
        if ( tab === null ) {
            throw new ExtensionError(`Invalid tab ID: ${id}`);
        }
        return tab;
    }

    async executeScript(context, args) {
        const [ tabId, details ] = tabIdAndDetails(args);
        const source = this.sources.resolve(details, context.url);
        const runAt = checkRunAt(details.runAt);
        const text = this.sources.textOf(source);
        const tab = await this.tabInNextTask(context, tabId);
        return Promise.all(this.targetsOf(tab, details).map(win =>
            this.whenFrameReached(win, runAt, frame => {
                let value;
                try {
                    value = frame.evaluate(text, source.url);
                } catch (ex) {
                    Cu.reportError(ex);
                    throw new ExtensionError(ex && ex.message ? ex.message : String(ex));
                }
                return resultOf(frame, value);
            })
        ));
    }

    // A shared sheet's name stands for it (see SharedSheets).
    sheetOf(context, details) {
        return this.sharedSheets.get(details.code) || this.sources.sheetOf(
            this.sources.resolve(details, context.url),
            checkCSSOrigin(details.cssOrigin)
        );
    }

    // The sheets documents have.
    sheetsInUse() {
        const out = new Set();
        for ( const context of this.extension.contexts.values() ) {
            if ( context.isContentScript === false ) { continue; }
            for ( const sheet of context.sheets ) { out.add(sheet); }
        }
        return out;
    }

    // Sheets are mostly asked for by a message of a page's content script:
    // added in a microtask, unless uBO turned that off.
    sheetDelay() {
        return this.extension.uxpOptions.fastMessages ? nextMicrotask : nextTask;
    }

    async insertCSS(context, args) {
        const [ tabId, details ] = tabIdAndDetails(args);
        const sheet = this.sheetOf(context, details);
        const runAt = checkRunAt(details.runAt);
        const tab = await this.tabInNextTask(context, tabId, this.sheetDelay());
        await Promise.all(this.targetsOf(tab, details).map(win =>
            this.whenFrameReached(win, runAt, frame => { frame.addSheet(sheet); })
        ));
    }

    async removeCSS(context, args) {
        const [ tabId, details ] = tabIdAndDetails(args);
        const sheet = this.sheetOf(context, details);
        const tab = await this.tabInNextTask(context, tabId, this.sheetDelay());
        for ( const win of this.targetsOf(tab, details) ) {
            const frame = this.existingContext(win);
            if ( frame !== null ) { frame.removeSheet(sheet); }
        }
    }

    /**************************************************************************/

    // tabs.sendMessage(), tabs.connect(): to the content scripts of a tab,
    // or of one of its frames, whose document is shown.

    inTab(tabId, frameId) {
        const tab = typeof tabId === 'number' ? this.tracker.tabById(tabId) : null;
        const browser = tab !== null ? tab.linkedBrowser : null;
        return other => browser !== null &&
            other.isContentScript &&
            other.isCurrent &&
            (frameId === undefined || other.frameId === frameId) &&
            this.tracker.browserForContentWindow(other.window) === browser;
    }

    sendMessage(context, tabId, message, options) {
        const { messaging } = this;
        const receivers = messaging.receiversOf(
            messaging.onMessage,
            context,
            this.inTab(tabId, frameIdOption(options))
        );
        return messaging.deliver(context, message, receivers);
    }

    connect(context, tabId, info) {
        const { messaging } = this;
        const options = info !== null && typeof info === 'object' ? info : {};
        const receivers = messaging.receiversOf(
            messaging.onConnect,
            context,
            this.inTab(tabId, frameIdOption(options))
        );
        return messaging.connectTo(context, options.name, receivers);
    }

    /**************************************************************************/

    // contentScripts.register(): as in Firefox, a registration lasts as long
    // as the page which made it.

    register(context, options) {
        if ( options === null || typeof options !== 'object' ) {
            throw new ExtensionError('Missing content script options');
        }
        const script = new ContentScript(this.sources, options, context.url);
        // Written now, so that pages need not wait for them.
        if ( script.world === 'MAIN' ) {
            script.pageFiles = script.js.map(source =>
                this.pageScripts.acquire(this.sources.textOf(source))
            );
        }
        this.registered.add(script);
        const unregister = ( ) => {
            if ( this.registered.delete(script) && script.pageFiles !== null ) {
                for ( const entry of script.pageFiles ) {
                    this.pageScripts.release(entry);
                }
            }
            context.forgetOnUnload(unregister);
        };
        context.callOnUnload(unregister);
        const handle = context.createObject();
        handle.unregister = context.exportFunction(( ) => {
            unregister();
            return context.pagePromise(undefined);
        }, handle);
        return new PageValue(handle);
    }
};

/******************************************************************************/

const createContentAPIs = function(extension) {
    const scripts = new ContentScripts(extension);
    scripts.start();
    extension.contentScripts = scripts;
    extension.elementLoads = scripts.elementLoads;
    extension.onShutdown(( ) => {
        extension.contentScripts = null;
        extension.elementLoads = null;
        scripts.stop();
    });

    const tree = {
        tabs: {
            executeScript: apiAsync((context, ...args) => scripts.executeScript(context, args)),
            insertCSS: apiAsync((context, ...args) => scripts.insertCSS(context, args)),
            removeCSS: apiAsync((context, ...args) => scripts.removeCSS(context, args)),
            sendMessage: apiAsync((context, tabId, message, options) =>
                scripts.sendMessage(context, tabId, message, options)
            ),
            connect: apiSync((context, tabId, info) => scripts.connect(context, tabId, info)),
        },
        contentScripts: {
            register: apiAsync((context, options) => scripts.register(context, options)),
        },
        // Not WebExtension API: what UXP offers besides.
        uxp: {
            // What uBO turns off of what this layer does on its own
            // (Extension.uxpOptions): known names, of the same type.
            configure: apiSync((context, options) => {
                const { uxpOptions } = extension;
                const given = context.cloneIn(options);
                if ( given === null || typeof given !== 'object' ) { return; }
                for ( const [ name, value ] of Object.entries(given) ) {
                    if ( Object.prototype.hasOwnProperty.call(uxpOptions, name) === false ) { continue; }
                    if ( typeof uxpOptions[name] !== typeof value ) { continue; }
                    uxpOptions[name] = value;
                }
            }),
            onElementLoad: scripts.elementLoads.onElementLoad,
            onBeforeLoad: scripts.elementLoads.onBeforeLoad,
            forgetLoadAnswers: apiSync(( ) => { scripts.elementLoads.forget(); }),
            onDocumentStart: scripts.documentScripts.onDocumentStart,
            onSheetsNotShared: scripts.sharedSheets.onNotShared,
            registerSheet: apiSync((context, css) => scripts.sharedSheets.register(css)),
            unregisterSheet: apiSync((context, name) => { scripts.sharedSheets.unregister(name); }),
            // A request's headers, asked for when needed: uBO's header
            // filters (requestheader=) read them from onHeadersReceived,
            // instead of keeping every request's from onSendHeaders.
            requestHeaders: apiSync((context, requestId) => {
                const { webRequest } = extension;
                return webRequest !== null ? webRequest.requestHeadersOf(requestId) : null;
            }),
            stopScripts: apiSync((context, requestId, filters) => {
                const { webRequest } = extension;
                const channel = webRequest !== null ? webRequest.channelOf(requestId) : null;
                if ( channel === null || Array.isArray(filters) === false ) { return false; }
                return scripts.scriptStops.expect(channel, context.cloneIn(filters), context.window.document);
            }),
        },
    };

    return {
        build: ( ) => tree,
    };
};

/******************************************************************************/

return { createContentAPIs };

})();
