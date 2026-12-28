/*******************************************************************************

    uBlock Origin for UXP - debug harness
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

// Shipped only in debug builds (tools/make-uxp.mjs --debug). Driven by prefs
// under extensions.ublock-uxp.uxpTest., which tools/uxp-test.mjs writes into a
// throwaway profile:
//   scenario  ''         mirror the console to <profile>/uxp-test/console.log
//             'probe'    also probe the platform
//             'boot'     ... check that uBO boots completely
//             'network'  ... check network filtering, from browser launch on
//             'cosmetic' ... check cosmetic filters, scriptlets, and the
//                        content-script APIs
//             'ui'       ... check the toolbar button, popup, context menu
//                        and keyboard shortcuts
//             'filtering' ... check what only Firefox gives uBO: HTML
//                        filtering and replace=, CNAME uncloaking, redirect=
//                        and web-accessible resources, csp=, permissions=,
//                        header=, requestheader=, strict blocking,
//                        privacy settings
//             'guards'   ... check what must never get past uBO, nor be
//                        mixed up: its own files, requests while it starts,
//                        popups, tabs moved to another window
//             'uninstall' ... remove the add-on, check what it left behind
//             'uninstall-disabled' ... the same, disabling it first
//             'update'   ... check what this browser's update checker makes
//                        of the release's update manifest
//                        (updateManifest, updateExpected)
//             'stop-busy' ... disable the add-on while pages load, while
//                        it boots and while it filters; re-enable it
//                        (keepConsoleLog: the next instance appends)
//             'stalls'   ... measure the main thread's stalls on a first
//                        install, a reload of all lists, a selfie save
//             'compile'  ... check that the engine's worker compiles each
//                        list as uBO's own compiler does, byte for byte
//             'few-lists' ... check a start with hardly any list selected
//             'start-failures' ... check that uBO blocks and keeps the
//                        user's lists when steps of its startup fail
//             'js-off'   ... check uBO with JavaScript off in the browser
//             'button-place' ... check the toolbar and the size which Pale
//                        Moon's toolbar button gets
//             and write <scenario>.json
//   autoQuit  true    quit the application once the scenario is done
// Without autoQuit, a manually installed debug build never quits the browser.

/* global indexedDB */
/* exported harness */

'use strict';

// `var` so that loadSubScript() exposes it to bootstrap.js.
var harness = (( ) => {

const { classes: Cc, interfaces: Ci, utils: Cu } = Components;
const { Services } = Cu.import('resource://gre/modules/Services.jsm', {});
const { XPCOMUtils } = Cu.import('resource://gre/modules/XPCOMUtils.jsm', {});
const { NetUtil } = Cu.import('resource://gre/modules/NetUtil.jsm', {});
const { setTimeout, clearTimeout } = Cu.import('resource://gre/modules/Timer.jsm', {});

Cu.importGlobalProperties([ 'indexedDB' ]);

const prefs = Services.prefs.getBranch('extensions.ublock-uxp.uxpTest.');
const appShell = Cc['@mozilla.org/appshell/appShellService;1']
    .getService(Ci.nsIAppShellService);

const SCENARIO_TIMEOUT = 240000;
const PREF_MANAGED_STORAGE = 'extensions.ublock-uxp.managedStorage';
// Module scripts report their resolved jar:file: URL, not the chrome:// one.
// Our add-on's code, not that of another add-on installed beside it (legacy
// uBO, in the `legacy` scenario).
const OWN_SOURCES = /^(?:chrome:\/\/ublock-uxp\/|moz-extension:\/\/|resource:\/\/ublock-uxp-probe\/|jar:file:.+\/ublock@sinfulosd\.xpi!\/)/;

let addonData = null;
let outDir = null;
let host = null;
let extension = null;
const consoleLines = [];

/******************************************************************************/

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

const getPref = function(name, fallback) {
    try {
        switch ( prefs.getPrefType(name) ) {
        case prefs.PREF_BOOL: return prefs.getBoolPref(name);
        case prefs.PREF_INT: return prefs.getIntPref(name);
        case prefs.PREF_STRING: return prefs.getCharPref(name);
        }
    } catch {
    }
    return fallback;
};

const readAnyPref = function(name) {
    try {
        switch ( Services.prefs.getPrefType(name) ) {
        case Services.prefs.PREF_BOOL: return Services.prefs.getBoolPref(name);
        case Services.prefs.PREF_INT: return Services.prefs.getIntPref(name);
        case Services.prefs.PREF_STRING: return Services.prefs.getCharPref(name);
        }
    } catch {
    }
    return null;
};

// The browser's own value, without the user's; null if it has none.
const readDefaultPref = function(name) {
    const branch = Services.prefs.getDefaultBranch('');
    try {
        switch ( branch.getPrefType(name) ) {
        case branch.PREF_BOOL: return branch.getBoolPref(name);
        case branch.PREF_INT: return branch.getIntPref(name);
        case branch.PREF_STRING: return branch.getCharPref(name);
        }
    } catch {
    }
    return null;
};

// `name`: a path in outDir, its parts separated by `/`.
const writeText = function(name, text, append = false) {
    const file = outDir.clone();
    for ( const part of name.split('/') ) { file.append(part); }
    const stream = Cc['@mozilla.org/network/file-output-stream;1']
        .createInstance(Ci.nsIFileOutputStream);
    // PR_WRONLY | PR_CREATE_FILE | (PR_APPEND or PR_TRUNCATE)
    stream.init(file, 0x02 | 0x08 | (append ? 0x10 : 0x20), 0o644, 0);
    const converter = Cc['@mozilla.org/intl/converter-output-stream;1']
        .createInstance(Ci.nsIConverterOutputStream);
    converter.init(stream, 'UTF-8', 0, 0);
    converter.writeString(text);
    converter.close();
};

// A local file's bytes, as a binary string (a TestServer body).
const readBytes = function(filePath) {
    const file = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
    file.initWithPath(filePath);
    const stream = Cc['@mozilla.org/network/file-input-stream;1']
        .createInstance(Ci.nsIFileInputStream);
    stream.init(file, 0x01, 0, 0); // PR_RDONLY
    try {
        return NetUtil.readInputStreamToString(stream, stream.available());
    } finally {
        stream.close();
    }
};

/******************************************************************************/

// Console mirroring: nsIConsoleService carries script errors and warnings,
// the console API (console.log() & co.) is a separate observer topic.

const record = function(kind, text, source = '', keep = true) {
    if ( keep ) {
        consoleLines.push({ kind, text, source, time: Date.now() });
    }
    const time = new Date().toISOString().slice(11, 23);
    const where = source !== '' ? ` @ ${source}` : '';
    try {
        writeText('console.log', `${time} [${kind}] ${text}${where}\n`, true);
    } catch {
    }
};

const log = function(text) {
    record('harness', text);
};

const recordConsoleMessage = function(message, keep = true) {
    if ( message instanceof Ci.nsIScriptError ) {
        const flags = message.flags;
        const kind = (flags & Ci.nsIScriptError.warningFlag) !== 0
            ? 'warn'
            : (flags & Ci.nsIScriptError.infoFlag) !== 0 ? 'info' : 'error';
        const source = message.sourceName
            ? `${message.sourceName}:${message.lineNumber}:${message.columnNumber}`
            : '';
        record(kind, `${message.errorMessage} [${message.category}]`, source, keep);
        return;
    }
    record('message', message.message, '', keep);
};

const consoleListener = {
    observe(message) {
        recordConsoleMessage(message);
    },
    QueryInterface: XPCOMUtils.generateQI([ Ci.nsIConsoleListener ]),
};

const stringify = function(value) {
    if ( typeof value === 'string' ) { return value; }
    if ( value && typeof value.message === 'string' && typeof value.stack === 'string' ) {
        return `${value.name}: ${value.message}`;
    }
    try {
        const json = JSON.stringify(value);
        if ( json !== undefined ) { return json; }
    } catch {
    }
    return String(value);
};

const consoleAPIObserver = {
    observe(subject) {
        const event = subject.wrappedJSObject;
        const text = Array.from(event.arguments || [], stringify).join(' ');
        const source = event.filename ? `${event.filename}:${event.lineNumber}` : '';
        record(`console.${event.level}`, text, source);
    },
};

/******************************************************************************/

// Probe tables. Each entry is an expression that is truthy when supported.

const has = path => `typeof ${path} !== 'undefined'`;

// Parsed with new Function(), never executed.
const SYNTAX_PROBES = {
    'optional chaining': 'a?.b',
    'nullish coalescing': 'a ?? b',
    'logical assignment': 'a ||= b; a &&= b; a ??= b',
    'numeric separators': '1_000',
    'BigInt literal': '1n',
    'optional catch binding': 'try {} catch {}',
    'object rest/spread': 'const { a, ...r } = { ...b }',
    'async iteration': 'async function f() { for await (const x of y) {} }',
    'async generator': 'async function* g() {}',
    'dynamic import()': 'import("./x.js")',
    'class public fields': 'class A { x = 1; static y = 2; }',
    'class private fields': 'class A { #x = 1; m() { return this.#x; } }',
    'class private methods': 'class A { #m() {} n() { this.#m(); } }',
    'class static block': 'class A { static { } }',
    'private brand check': 'class A { #x; static h(o) { return #x in o; } }',
    'regex named groups': '/(?<y>a)/',
    'regex lookbehind': '/(?<=a)b/',
    'regex dotAll flag': '/./s',
    'regex unicode property escapes': '/\\p{L}/u',
    'regex d flag': '/a/d',
    'regex v flag': '/[\\p{L}--[a-z]]/v',
};

const BUILTIN_PROBES = Object.fromEntries([
    'globalThis', 'Array.prototype.at', 'Array.prototype.flat',
    'Array.prototype.findLast', 'Array.prototype.toSorted',
    'Array.prototype.with', 'Array.fromAsync', 'Object.fromEntries',
    'Object.hasOwn', 'Object.groupBy', 'Map.groupBy',
    'String.prototype.replaceAll', 'String.prototype.at',
    'String.prototype.matchAll', 'String.prototype.isWellFormed',
    'Promise.allSettled', 'Promise.any', 'Promise.withResolvers',
    'AggregateError', 'WeakRef', 'FinalizationRegistry',
    'Set.prototype.union', 'Iterator.prototype.map', 'structuredClone',
    'queueMicrotask', 'Intl.Segmenter', 'Intl.ListFormat',
    'Intl.RelativeTimeFormat', 'Intl.DisplayNames', 'Intl.Locale', 'BigInt',
    'WebAssembly', 'Symbol.asyncIterator',
].map(path => [ path, has(path) ]).concat([
    [ 'Error cause', `new Error('', { cause: 1 }).cause === 1` ],
]));

const DOM_PROBES = Object.fromEntries([
    'fetch', 'AbortController', 'AbortSignal.timeout', 'AbortSignal.any',
    'TextEncoder', 'TextDecoder', 'TextDecoderStream', 'CompressionStream',
    'DecompressionStream', 'ReadableStream', 'WritableStream',
    'TransformStream', 'Blob.prototype.text', 'Blob.prototype.arrayBuffer',
    'URL', 'URL.canParse', 'URLSearchParams', 'crypto.getRandomValues',
    'crypto.randomUUID', 'crypto.subtle', 'indexedDB', 'Worker',
    'SharedWorker', 'WebAssembly.instantiateStreaming',
    'requestIdleCallback', 'IntersectionObserver', 'ResizeObserver',
    'MutationObserver', 'BroadcastChannel', 'CSS.supports', 'CSS.escape',
    'Element.prototype.attachShadow', 'Element.prototype.closest',
    'Element.prototype.toggleAttribute', 'Element.prototype.replaceChildren',
    'Element.prototype.checkVisibility', 'Element.prototype.getAnimations',
    'HTMLDialogElement', 'HTMLTemplateElement', 'navigator.clipboard',
    'navigator.locks', 'CSSStyleSheet',
].map(path => [ path, has(path) ]).concat([
    [ 'adoptedStyleSheets', `'adoptedStyleSheets' in Document.prototype` ],
    [ 'module scripts', `'noModule' in HTMLScriptElement.prototype` ],
    [ 'selector :has()', `CSS.supports('selector(a:has(b))')` ],
    [ 'selector :is()', `CSS.supports('selector(:is(a))')` ],
    [ 'selector :where()', `CSS.supports('selector(:where(a))')` ],
    [ 'CSS nesting', `CSS.supports('selector(&)')` ],
    [ 'CSS color-mix()', `CSS.supports('color', 'color-mix(in srgb, red, blue)')` ],
    [ 'display: contents', `CSS.supports('display', 'contents')` ],
]));

const XPCOM_INTERFACES = [
    'nsITraceableChannel', 'nsIHttpChannel', 'nsIHttpChannelInternal',
    'nsIProxiedChannel', 'nsIUploadChannel2', 'nsILoadInfo', 'nsILoadContext',
    'nsIChannelEventSink', 'nsIClassifiedChannel', 'nsIDNSService',
    'nsIDNSRecord', 'nsIContentPolicy', 'nsIWebProgressListener',
    'nsIWebNavigation', 'nsIWindowlessBrowser', 'nsIStyleSheetService',
    'nsIDOMWindowUtils', 'nsIMessageListenerManager', 'nsIFrameScriptLoader',
    'nsIProcessScriptLoader', 'nsIProtocolHandler',
    'nsISubstitutingProtocolHandler', 'nsIResProtocolHandler',
    'nsIAddonPolicyService', 'nsIStreamListenerTee', 'nsIStorageStream',
    'mozIStorageService', 'nsIEffectiveTLDService', 'nsIIDNService',
    'nsIUUIDGenerator', 'nsICryptoHash', 'nsIXULStore',
    'nsIScriptSecurityManager', 'nsIContentSecurityPolicy',
    'nsIEventListenerService', 'nsIWebRequestListener',
];

const XPCOM_CONSTANTS = [
    'nsIDNSService.RESOLVE_CANONICAL_NAME',
    'nsIContentPolicy.TYPE_FETCH', 'nsIContentPolicy.TYPE_BEACON',
    'nsIContentPolicy.TYPE_WEBSOCKET', 'nsIContentPolicy.TYPE_IMAGESET',
    'nsIContentPolicy.TYPE_WEB_MANIFEST', 'nsIContentPolicy.TYPE_MEDIA',
    'nsIContentPolicy.TYPE_FONT', 'nsIContentPolicy.TYPE_PING',
    'nsIContentPolicy.TYPE_CSP_REPORT', 'nsIContentPolicy.TYPE_SAVEAS_DOWNLOAD',
    'nsIDOMWindowUtils.USER_SHEET', 'nsIDOMWindowUtils.AUTHOR_SHEET',
];

const XPCOM_CONTRACTS = [
    '@mozilla.org/network/protocol;1?name=moz-extension',
    '@mozilla.org/addons/policy-service;1',
    '@mozilla.org/network/dns-service;1',
    '@mozilla.org/content/style-sheet-service;1',
    '@mozilla.org/network/stream-listener-tee;1',
    '@mozilla.org/storage/service;1',
    '@mozilla.org/network/effective-tld-service;1',
    '@mozilla.org/browser/sessionstore;1',
];

const CU_FUNCTIONS = [
    'Sandbox', 'evalInSandbox', 'exportFunction', 'cloneInto',
    'createObjectIn', 'waiveXrays', 'unwaiveXrays', 'isXrayWrapper',
    'getObjectPrincipal', 'importGlobalProperties', 'unload',
];

const MODULES = [
    'resource://gre/modules/WebRequest.jsm',
    'resource://gre/modules/WebRequestCommon.jsm',
    'resource://gre/modules/MatchPattern.jsm',
    'resource://gre/modules/WebNavigation.jsm',
    'resource://gre/modules/WebNavigationFrames.jsm',
    'resource://gre/modules/ExtensionUtils.jsm',
    'resource://gre/modules/Extension.jsm',
    'resource://gre/modules/ExtensionContent.jsm',
    'resource://gre/modules/E10SUtils.jsm',
    'resource://gre/modules/Sqlite.jsm',
    'resource://gre/modules/osfile.jsm',
    'resource://gre/modules/PrivateBrowsingUtils.jsm',
    'resource://gre/modules/AddonManager.jsm',
    'resource://gre/modules/BrowserUtils.jsm',
    'resource://gre/modules/PromiseUtils.jsm',
    'resource://gre/modules/AsyncShutdown.jsm',
    'resource://gre/modules/FileUtils.jsm',
    'resource://gre/modules/CustomizableUI.jsm',
    'resource:///modules/CustomizableUI.jsm',
    'resource:///modules/RecentWindow.jsm',
    'resource:///modules/sessionstore/SessionStore.jsm',
];

const PREFS = [
    'dom.moduleScripts.enabled', 'javascript.options.wasm',
    'dom.workers.enabled', 'dom.webcomponents.enabled',
    'dom.webcomponents.shadowdom.enabled', 'dom.indexedDB.enabled',
    'browser.tabs.remote.autostart', 'dom.ipc.processCount',
    'network.prefetch-next', 'network.dns.disablePrefetch',
    'network.predictor.enabled', 'browser.send_pings',
    'media.peerconnection.enabled', 'general.useragent.compatMode.firefox',
];

// Every upstream page: loading each one makes the engine parse its module
// graph, so unsupported syntax anywhere in upstream shows up as an error.
const PAGES = [
    'background.html', 'popup-fenix.html', 'dashboard.html', 'settings.html',
    '3p-filters.html', '1p-filters.html', 'dyna-rules.html', 'whitelist.html',
    'advanced-settings.html', 'about.html', 'support.html', 'logger-ui.html',
    'asset-viewer.html', 'code-viewer.html', 'cloud-ui.html',
    'document-blocked.html', 'devtools.html', 'no-dashboard.html', 'blank.html',
    'web_accessible_resources/epicker-ui.html',
    'web_accessible_resources/dom-inspector.html',
    'web_accessible_resources/click2load.html',
    'web_accessible_resources/noop.html',
];

/******************************************************************************/

const evaluateIn = function(win, table) {
    const out = {};
    for ( const [ name, expr ] of Object.entries(table) ) {
        try {
            out[name] = Boolean(new win.Function(`return (${expr});`)());
        } catch {
            out[name] = false;
        }
    }
    return out;
};

const parseIn = function(win, table) {
    const out = {};
    for ( const [ name, source ] of Object.entries(table) ) {
        try {
            new win.Function(source); // compiled, never run
            out[name] = true;
        } catch {
            out[name] = false;
        }
    }
    return out;
};

const resourceExists = function(url) {
    try {
        const channel = NetUtil.newChannel({ uri: url, loadUsingSystemPrincipal: true });
        const stream = typeof channel.open2 === 'function'
            ? channel.open2()
            : channel.open();
        stream.close();
        return true;
    } catch {
        return false;
    }
};

const probeXPCOM = function() {
    const constants = {};
    for ( const path of XPCOM_CONSTANTS ) {
        const [ iface, name ] = path.split('.');
        constants[path] = Ci[iface] !== undefined && Ci[iface][name] !== undefined
            ? Ci[iface][name]
            : null;
    }
    return {
        interfaces: Object.fromEntries(XPCOM_INTERFACES.map(name => [ name, Ci[name] !== undefined ])),
        constants,
        contracts: Object.fromEntries(XPCOM_CONTRACTS.map(name => [ name, name in Cc ])),
        cuFunctions: Object.fromEntries(CU_FUNCTIONS.map(name => [ name, typeof Cu[name] === 'function' ])),
        modules: Object.fromEntries(MODULES.map(url => [ url, resourceExists(url) ])),
    };
};

const probeEnvironment = function(win) {
    const appinfo = Services.appinfo;
    let remoteTabs = null;
    try {
        remoteTabs = appinfo.browserTabsRemoteAutostart;
    } catch {
    }
    return {
        appName: appinfo.name,
        appVersion: appinfo.version,
        appID: appinfo.ID,
        platformVersion: appinfo.platformVersion,
        platformBuildID: appinfo.platformBuildID,
        os: appinfo.OS,
        abi: appinfo.XPCOMABI,
        processType: appinfo.processType,
        browserTabsRemoteAutostart: remoteTabs,
        userAgent: win.navigator.userAgent,
        languages: Array.from(win.navigator.languages || []),
        prefs: Object.fromEntries(PREFS.map(name => [ name, readAnyPref(name) ])),
    };
};

// moz-extension:// is the origin upstream checks to enable its Firefox code
// paths (vapi-common.js), so whether UXP still has a handler for it matters.
const probeMozExtension = function() {
    const out = {
        contract: '@mozilla.org/network/protocol;1?name=moz-extension' in Cc,
    };
    try {
        const handler = Services.io.getProtocolHandler('moz-extension');
        out.scheme = handler.scheme;
        out.substituting = Ci.nsISubstitutingProtocolHandler !== undefined &&
            handler instanceof Ci.nsISubstitutingProtocolHandler;
        // Throws NS_ERROR_NOT_AVAILABLE when flags are computed per URI.
        try {
            out.protocolFlags = handler.protocolFlags;
        } catch {
            out.protocolFlags = 'dynamic';
        }
    } catch (ex) {
        out.error = String(ex);
    }
    // Firefox's moz-extension handler asks this service which URIs web
    // content may load (web_accessible_resources).
    try {
        const policy = Cc['@mozilla.org/addons/policy-service;1']
            .getService(Ci.nsIAddonPolicyService);
        const impl = policy.wrappedJSObject;
        if ( impl ) {
            const names = new Set();
            for ( let o = impl; o && o !== Object.prototype; o = Object.getPrototypeOf(o) ) {
                for ( const name of Object.getOwnPropertyNames(o) ) {
                    if ( typeof impl[name] === 'function' ) { names.add(name); }
                }
            }
            out.policyService = Array.from(names).sort();
        } else {
            out.policyService = 'native';
        }
    } catch (ex) {
        out.policyService = `error: ${ex}`;
    }
    return out;
};

/******************************************************************************/

// A chrome windowless browser hosting one XUL document, into which pages are
// loaded as iframes -- the same setup legacy uBO used for its background page.

const createHost = function() {
    return new Promise(resolve => {
        const browser = appShell.createWindowlessBrowser(true);
        browser.QueryInterface(Ci.nsIInterfaceRequestor);
        const webProgress = browser.getInterface(Ci.nsIWebProgress);
        const listener = {
            QueryInterface: XPCOMUtils.generateQI([
                Ci.nsIWebProgressListener,
                Ci.nsISupportsWeakReference,
            ]),
            onStateChange(progress, request, flags) {
                if ( !request ) { return; }
                if ( (flags & Ci.nsIWebProgressListener.STATE_STOP) === 0 ) { return; }
                webProgress.removeProgressListener(listener);
                host.listener = null;
                resolve();
            },
            onLocationChange() {},
            onProgressChange() {},
            onStatusChange() {},
            onSecurityChange() {},
        };
        // The progress listener is held weakly: keep it alive here.
        host = { browser, listener };
        webProgress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_STATE_DOCUMENT);
        browser.document.location =
            `data:application/vnd.mozilla.xul+xml;charset=utf-8,<window id='ublock-uxp-probe'/>`;
    });
};

const destroyHost = function() {
    if ( host === null ) { return; }
    if ( typeof host.browser.close === 'function' ) {
        host.browser.close();
    }
    host = null;
};

// Polls readyState: the iframe's load event never fired in this setup. Gives
// up after 2 s stuck at 'interactive', or 8 s overall.
const loadPage = function(url) {
    return new Promise(resolve => {
        const doc = host.browser.document;
        const iframe = doc.createElementNS('http://www.w3.org/1999/xhtml', 'iframe');
        iframe.setAttribute('src', url);
        doc.documentElement.appendChild(iframe);
        const started = Date.now();
        let interactiveSince = 0;
        const poll = ( ) => {
            let readyState = 'none';
            try {
                const pageDoc = iframe.contentDocument;
                if ( pageDoc !== null && pageDoc.documentURI === url ) {
                    readyState = pageDoc.readyState;
                }
            } catch {
            }
            const now = Date.now();
            if ( readyState === 'interactive' && interactiveSince === 0 ) {
                interactiveSince = now;
            }
            if (
                readyState === 'complete' ||
                interactiveSince !== 0 && now - interactiveSince > 2000 ||
                now - started > 8000
            ) {
                resolve({ iframe, readyState });
                return;
            }
            setTimeout(poll, 50);
        };
        poll();
    });
};

// Load a page, let its modules settle, collect the console output it caused.
const probePage = async function(url) {
    const first = consoleLines.length;
    const { iframe, readyState } = await loadPage(url);
    await sleep(1000);
    const messages = consoleLines.slice(first)
        .filter(line => line.kind === 'error' || line.kind.startsWith('console.error'))
        .filter(line => OWN_SOURCES.test(line.source) || OWN_SOURCES.test(line.text))
        .map(line => `${line.text} @ ${line.source}`);
    let principal = null;
    try {
        const p = iframe.contentDocument.nodePrincipal;
        principal = Services.scriptSecurityManager.isSystemPrincipal(p) ? 'system' : p.origin;
    } catch {
    }
    return { url, readyState, principal, iframe, messages };
};

const pageResult = r => ({
    url: r.url,
    readyState: r.readyState,
    principal: r.principal,
    errors: r.messages,
});

const probePages = async function(report) {
    const results = [];
    let bgWindow = null;
    for ( const page of PAGES ) {
        const result = await probePage(`chrome://ublock-uxp/content/${page}`);
        if ( page === 'background.html' && result.readyState !== 'none' ) {
            bgWindow = result.iframe.contentWindow;
        } else {
            result.iframe.remove();
        }
        results.push(pageResult(result));
    }

    // Same background page through other schemes, for the scheme decision.
    const resProtocol = Services.io.getProtocolHandler('resource')
        .QueryInterface(Ci.nsIResProtocolHandler);
    resProtocol.setSubstitution('ublock-uxp-probe', addonData.resourceURI);
    const viaResource = await probePage('resource://ublock-uxp-probe/background.html');
    viaResource.iframe.remove();
    resProtocol.setSubstitution('ublock-uxp-probe', null);
    results.push(pageResult(viaResource));

    if ( report.mozExtension.substituting ) {
        const handler = Services.io.getProtocolHandler('moz-extension')
            .QueryInterface(Ci.nsISubstitutingProtocolHandler);
        const uuid = Cc['@mozilla.org/uuid-generator;1']
            .getService(Ci.nsIUUIDGenerator)
            .generateUUID().toString().slice(1, -1);
        handler.setSubstitution(uuid, addonData.resourceURI);
        const viaMozExt = await probePage(`moz-extension://${uuid}/background.html`);
        viaMozExt.iframe.remove();
        handler.setSubstitution(uuid, null);
        results.push(pageResult(viaMozExt));
    }

    return { results, bgWindow };
};

/******************************************************************************/

const runProbes = async function() {
    const report = { mozExtension: probeMozExtension(), xpcom: probeXPCOM() };
    await createHost();
    const pages = await probePages(report);
    const win = pages.bgWindow || appShell.hiddenDOMWindow;
    report.probedIn = pages.bgWindow ? 'chrome://ublock-uxp/content/background.html' : 'hiddenDOMWindow';
    report.environment = probeEnvironment(win);
    report.syntax = parseIn(win, SYNTAX_PROBES);
    report.builtins = evaluateIn(win, BUILTIN_PROBES);
    report.dom = evaluateIn(win, DOM_PROBES);
    report.pages = pages.results;
    destroyHost();

    const unsupported = table => Object.keys(table).filter(k => table[k] === false);
    const env = report.environment;
    // Without a `browser` object every page fails with "X is undefined";
    // anything else (syntax, module loading, ...) is worth a look.
    const expected = /^TypeError: [\w.$]+ is undefined /;
    const unexpected = new Set();
    for ( const page of report.pages ) {
        for ( const message of page.errors ) {
            if ( expected.test(message) === false ) { unexpected.add(message); }
        }
    }
    report.summary = {
        app: `${env.appName} ${env.appVersion} (UXP ${env.platformVersion})`,
        userAgent: env.userAgent,
        mozExtension: report.mozExtension,
        unsupportedSyntax: unsupported(report.syntax),
        unsupportedBuiltins: unsupported(report.builtins),
        unsupportedDOM: unsupported(report.dom),
        missingInterfaces: unsupported(report.xpcom.interfaces),
        missingConstants: Object.keys(report.xpcom.constants)
            .filter(k => report.xpcom.constants[k] === null),
        missingContracts: unsupported(report.xpcom.contracts),
        missingCuFunctions: unsupported(report.xpcom.cuFunctions),
        modulesPresent: Object.keys(report.xpcom.modules).filter(k => report.xpcom.modules[k]),
        pagesNotComplete: report.pages
            .filter(p => p.readyState !== 'complete')
            .map(p => `${p.url} (${p.readyState})`),
        unexpectedPageErrors: Array.from(unexpected),
        backgroundPageBySchemes: report.pages
            .filter(p => p.url.endsWith('/background.html'))
            .map(p => `${p.url} -> ${p.readyState}, principal ${p.principal}, ${p.errors.length} errors`),
    };
    return report;
};

/******************************************************************************/

// Boot: the background page boots upstream uBO completely (filter lists
// compiled), and an extension page in a tab gets its data from the
// background page through runtime ports.

const waitFor = async function(fn, timeout, what) {
    const deadline = Date.now() + timeout;
    for (;;) {
        let value = null;
        try {
            value = fn();
        } catch {
        }
        if ( value ) { return value; }
        if ( Date.now() > deadline ) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await sleep(250);
    }
};

// Page data, read through Xray waivers, as plain chrome data.
const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

// The open browser windows, those without their tabs too (see
// windowsWithoutTabs()).
const browserWindows = function*() {
    const windows = Services.wm.getEnumerator('navigator:browser');
    while ( windows.hasMoreElements() ) { yield windows.getNext(); }
};

const openTab = async function(url) {
    const recent = Services.wm.getMostRecentWindow('navigator:browser');
    const win = recent.gBrowser.tabs !== undefined
        ? recent
        : Array.from(browserWindows()).find(win => win.gBrowser.tabs !== undefined);
    const tab = win.gBrowser.addTab(url);
    win.gBrowser.selectedTab = tab;
    const doc = await waitFor(( ) => {
        const d = tab.linkedBrowser.contentDocument;
        return d && d.documentURI === url && d.readyState === 'complete' ? d : null;
    }, 60000, url);
    return { tab, doc, close: ( ) => { win.gBrowser.removeTab(tab); } };
};

// Runs each part of a scenario on its own: a failure goes into
// report.errors and does not hide the next parts.
const sectionRunner = report => async (name, fn) => {
    try {
        await fn();
    } catch (ex) {
        report.errors = report.errors || {};
        report.errors[name] = String(ex);
    }
};

// Whether the page's own script can load the image at `url`: 'loaded',
// 'error' or 'timeout'. A load started from here would be the browser's.
const pageLoadsImage = function(doc, url) {
    const key = `load${Math.random().toString(36).slice(2)}`;
    const script = doc.createElement('script');
    script.textContent = `{
        const img = new Image();
        img.onload = ( ) => { document.documentElement.dataset.${key} = 'loaded'; };
        img.onerror = ( ) => { document.documentElement.dataset.${key} = 'error'; };
        img.src = ${JSON.stringify(url)};
    }`;
    doc.body.appendChild(script);
    return waitFor(( ) => doc.documentElement.dataset[key], 5000, url).catch(( ) => 'timeout');
};

const ownErrors = lines => lines
    .filter(line => line.kind === 'error' || line.kind === 'console.error')
    .filter(line => OWN_SOURCES.test(line.source))
    .map(line => `${line.text} @ ${line.source}`);

// The extension, its background page, and uBO once it reports "all ready"
// (allReadyAfter starts as '?', see background.js).
const whenUBOReady = async function() {
    const ext = await waitFor(( ) => extension, 30000, 'the extension');
    const bgWindow = await waitFor(( ) => ext.background && ext.background.window, 60000, 'the background page');
    const µb = await waitFor(( ) => {
        const µb = Cu.waiveXrays(bgWindow).µBlock;
        return µb && µb.readyToFilter === true &&
            µb.supportStats.allReadyAfter !== '?' ? µb : null;
    }, 180000, 'uBO to report "all ready"');
    const page = Cu.waiveXrays(bgWindow);
    if ( page.uxpInternals === undefined ) {
        const script = bgWindow.document.createElement('script');
        script.type = 'module';
        script.src = ext.getURL('uxp-debug/internals.js');
        bgWindow.document.head.append(script);
        await waitFor(( ) => page.uxpInternals, 10000, 'uxp-debug/internals.js');
    }
    return { ext, bgWindow, µb, frameManager: page.uxpInternals.frameManager };
};

const runBoot = async function() {
    const report = {};
    let failure = null;
    try {
        const { ext, bgWindow, µb } = await whenUBOReady();
        report.uuid = ext.uuid;
        const doc = bgWindow.document;
        report.background = `${doc.documentURI} (principal ${doc.nodePrincipal.origin})`;
        // The runtime relaxes it during boot only (Extension.jsm).
        await sleep(1000);
        report.scriptRunTimeAfterBoot = readAnyPref('dom.max_script_run_time');
        report.supportStats = plain(µb.supportStats);
        report.readyToFilter = µb.readyToFilter;
        report.lists = {};
        for ( const key of plain(µb.selectedFilterLists) ) {
            const entry = µb.availableFilterLists[key];
            report.lists[key] = entry
                ? `${entry.entryUsedCount} of ${entry.entryCount} filters in use`
                : 'missing from availableFilterLists';
        }

        const url = ext.getURL('3p-filters.html');
        const page = await openTab(url);
        report.dashboard = { url, principal: page.doc.nodePrincipal.origin };
        try {
            report.dashboard.listEntries = await waitFor(
                ( ) => page.doc.querySelectorAll('.listEntry[data-key]').length,
                15000, 'lists rendered in 3p-filters.html'
            );
        } catch {
            report.dashboard.listEntries = 0;
        }
        report.contexts = Array.from(ext.contexts.values(), c => `${c.viewType}: ${c.url}`);
        await sleep(500);
        page.close();
    } catch (ex) {
        failure = String(ex);
    }

    // The whole session: the add-on boots before the scenario starts.
    const lines = consoleLines;
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        background: report.background,
        allReadyAfter: report.supportStats && report.supportStats.allReadyAfter,
        cacheBackend: report.supportStats && report.supportStats.cacheBackend,
        readyToFilter: report.readyToFilter,
        scriptRunTimeAfterBoot: report.scriptRunTimeAfterBoot,
        backgroundRestarts: lines.filter(l => l.text.includes('was stopped; restarting it')).length,
        // On a relaunch (--keep-profile), uBO's saved engine, not a rebuild.
        engine: lines.some(l => l.text.includes('Loaded filtering engine from selfie'))
            ? 'loaded from its selfie'
            : 'built from the filter lists',
        filterLists: Object.entries(report.lists || {}).map(([ k, v ]) => `${k}: ${v}`),
        dashboard: report.dashboard
            ? `${report.dashboard.listEntries} filter lists rendered, principal ${report.dashboard.principal}`
            : undefined,
        contexts: report.contexts || [],
        ownErrors: ownErrors(lines),
        ubologTail: lines
            .filter(l => l.kind === 'console.info' && l.text.startsWith('[uBO]'))
            .slice(-15)
            .map(l => l.text.slice(0, 200)),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Network: a test page opened while uBO is still booting must not leak any
// blocked request; uBO must attribute the page's requests to its tab, block
// in subframes, and close a blocked popup.

const NETWORK_FILTERS = [
    '||127.0.0.1^*/uxp-blocked/',
    '||localhost^*/uxp-blocked/',
    '||localhost^*/popup.html$popup',
];

// Each test document records what loaded into body[data-results].
const recorderScript = expected => `
const results = {};
const save = ( ) => { document.body.dataset.results = JSON.stringify(results); };
for ( const img of document.images ) {
    const mark = ok => { results[img.id] = ok; save(); };
    if ( img.complete ) { mark(img.naturalWidth > 0); } else {
        img.onload = ( ) => { mark(true); };
        img.onerror = ( ) => { mark(false); };
    }
}
${expected}
save();`;

const testRoutes = function(path, port) {
    const html = body => ({ type: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8">${body}</html>` });
    const svg = color => ({
        type: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${color}"/></svg>`,
    });
    switch ( path ) {
    case '/page.html':
        return html(`<title>uxp-test</title>
<script src="/ok/script.js"></script>
<script src="/uxp-blocked/ad.js"></script>
</head><body>
<img id="okImage" src="/ok/image.svg"><img id="adImage" src="/uxp-blocked/ad.svg">
<iframe id="frame" src="http://localhost:${port}/frame.html"></iframe>
<script>${recorderScript(`
results.okScript = window.okScript === true;
results.adScript = window.adScript === true;
for ( const path of [ '/ok/xhr.txt', '/uxp-blocked/xhr.txt' ] ) {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', path);
    xhr.onload = ( ) => { results[path] = xhr.status; save(); };
    xhr.onerror = ( ) => { results[path] = 'error'; save(); };
    xhr.send();
}
setTimeout(( ) => { window.open('http://localhost:${port}/popup.html'); }, 500);`)}</script></body>`);
    case '/frame.html':
        return html(`</head><body><img id="okImage" src="/ok/frame-image.svg"><img id="adImage" src="/uxp-blocked/frame-ad.svg">
<script>${recorderScript('')}</script></body>`);
    case '/popup.html':
        return html('<title>popup</title></head><body>popup</body>');
    case '/ok/script.js':
        return { type: 'application/javascript', body: 'window.okScript = true;' };
    case '/uxp-blocked/ad.js':
        return { type: 'application/javascript', body: 'window.adScript = true;' };
    case '/ok/image.svg':
    case '/ok/frame-image.svg':
        return svg('green');
    case '/uxp-blocked/ad.svg':
    case '/uxp-blocked/frame-ad.svg':
        return svg('red');
    case '/ok/xhr.txt':
    case '/uxp-blocked/xhr.txt':
        return { type: 'text/plain', body: 'xhr' };
    default:
        return null;
    }
};

// A minimal HTTP/1.1 server on the loopback interface. It records every
// request it receives: a blocked resource must never show up there.
const TestServer = class {
    constructor(routes) {
        this.routes = routes;
        this.requests = [];
        this.socket = null;
        this.port = 0;
    }

    start() {
        this.socket = Cc['@mozilla.org/network/server-socket;1']
            .createInstance(Ci.nsIServerSocket);
        this.socket.init(-1, true, -1);
        this.port = this.socket.port;
        this.socket.asyncListen({
            onSocketAccepted: (server, transport) => { this.serve(transport); },
            onStopListening() {},
        });
    }

    stop() {
        if ( this.socket === null ) { return; }
        this.socket.close();
        this.socket = null;
    }

    serve(transport) {
        const input = transport.openInputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncInputStream);
        const output = transport.openOutputStream(Ci.nsITransport.OPEN_BLOCKING, 0, 0);
        let received = '';
        const reader = {
            onInputStreamReady: stream => {
                try {
                    const scriptable = Cc['@mozilla.org/scriptableinputstream;1']
                        .createInstance(Ci.nsIScriptableInputStream);
                    scriptable.init(stream);
                    received += scriptable.read(stream.available());
                } catch {
                    input.close();
                    output.close();
                    return;
                }
                if ( received.includes('\r\n\r\n') === false ) {
                    input.asyncWait(reader, 0, 0, Services.tm.mainThread);
                    return;
                }
                this.respond(received, input, output);
            },
        };
        input.asyncWait(reader, 0, 0, Services.tm.mainThread);
    }

    // A route may answer late (delayMs), or send the first half of its body
    // and the rest splitDelayMs later: requests and streams in flight.
    respond(request, input, output) {
        const path = request.split('\r\n', 1)[0].split(' ')[1] || '/';
        const host = (/^host:\s*(\S+)/im.exec(request) || [ '', '' ])[1];
        this.requests.push(`${host.replace(/:\d+$/, '')}${path}`);
        const route = this.routes(path.replace(/\?.*$/, ''), this.port);
        // A body is a binary string: one character per byte.
        const body = route !== null ? route.body : 'not found';
        const head = [
            `HTTP/1.1 ${route !== null ? route.status || '200 OK' : '404 Not Found'}`,
            `Content-Type: ${route !== null ? route.type : 'text/plain'}`,
            `Content-Length: ${body.length}`,
            'Cache-Control: no-store',
            'Connection: close',
            ...(route !== null && route.headers || []),
            '',
            '',
        ].join('\r\n');
        const send = text => { output.write(text, text.length); };
        const end = ( ) => {
            output.close();
            input.close();
        };
        const { delayMs = 0, splitDelayMs = 0 } = route || {};
        const answer = ( ) => {
            if ( splitDelayMs === 0 ) {
                send(head + body);
                end();
                return;
            }
            const half = body.length >> 1;
            send(head + body.slice(0, half));
            setTimeout(( ) => {
                send(body.slice(half));
                end();
            }, splitDelayMs);
        };
        if ( delayMs === 0 ) {
            answer();
        } else {
            setTimeout(answer, delayMs);
        }
    }
};

const openTabs = function() {
    const out = [];
    for ( const win of browserWindows() ) {
        out.push(...win.gBrowser.tabs);
    }
    return out;
};

const runNetwork = async function() {
    const report = {};
    let failure = null;
    const server = new TestServer(testRoutes);
    server.start();
    try {
        // Opened right away, while uBO is still booting.
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const tab = win.gBrowser.addTab(`http://127.0.0.1:${server.port}/page.html`, {});
        win.gBrowser.selectedTab = tab;
        const openedAt = Date.now();
        const { ext, µb, frameManager } = await whenUBOReady();
        report.uboReadyAfterPageOpened = `${Date.now() - openedAt} ms`;
        const doc = await waitFor(( ) => {
            const d = tab.linkedBrowser.contentDocument;
            if ( !d || d.readyState !== 'complete' || !d.body || !d.body.dataset.results ) { return null; }
            return Object.keys(JSON.parse(d.body.dataset.results)).length >= 6 ? d : null;
        }, 60000, 'the test page results');
        report.page = JSON.parse(doc.body.dataset.results);
        const frameDoc = doc.getElementById('frame').contentDocument;
        report.frame = frameDoc && frameDoc.body && frameDoc.body.dataset.results
            ? JSON.parse(frameDoc.body.dataset.results)
            : null;
        await sleep(3000);
        const tabId = ext.tabTracker.getId(tab.linkedBrowser);
        report.tabAttribution = `tab ${tabId}: uBO's context URL ${frameManager.getTopURL(tabId) || 'none'}`;
        const pageStore = µb.pageStoreFromTabId(tabId);
        report.pageStoreCounts = pageStore ? plain(pageStore.counts) : null;
        // The same page once more, now that uBO is there. (The profile is
        // new: on a first install, uBO lets requests through until it's
        // ready. The `guards` scenario has uBO start again instead.)
        const popupTabs = ( ) => openTabs()
            .filter(t => t.linkedBrowser.currentURI.spec.includes('/popup.html')).length;
        const popupsAtInstall = popupTabs();
        report.requestsAtInstall = server.requests.length;
        tab.linkedBrowser.reload();
        await sleep(5000);
        report.popupTabsLeft = popupTabs() - popupsAtInstall;
    } catch (ex) {
        failure = String(ex);
    }
    server.stop();
    const isBlocked = p => p.includes('/uxp-blocked/');
    const atInstall = server.requests.slice(0, report.requestsAtInstall);
    const leaks = server.requests.slice(atInstall.length).filter(isBlocked);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        uboReadyAfterPageOpened: report.uboReadyAfterPageOpened,
        noLeaks: leaks.length === 0 && server.requests.length > atInstall.length
            ? 'PASS'
            : `FAIL: ${leaks.join(', ') || 'not loaded again'}`,
        servedWhileInstalling: atInstall.filter(isBlocked),
        page: report.page,
        frame: report.frame,
        popupClosed: report.popupTabsLeft === 0 ? 'PASS' : `FAIL (${report.popupTabsLeft} left)`,
        tabAttribution: report.tabAttribution,
        pageStoreCounts: report.pageStoreCounts,
        serverRequests: server.requests,
        ownErrors: ownErrors(consoleLines),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Cosmetic: uBO's specific, generic and procedural cosmetic filters hide
// their targets in a page, its subframe and its about:blank frames, despite
// the page's own `!important` styles (user-origin CSS); its scriptlets run
// before the page's first script, in the page's own global, whatever its
// CSP; the content-script APIs behave as in Firefox.
//
// The scriptlets are of the kinds YouTube's filters use, each hooking
// something of the page's own: a value set on the window, then one nested
// in it (`set, ytInitialPlayerResponse.adPlacements, undefined`), JSON.parse
// (`json-prune`) and fetch() (`json-prune-fetch-response`). Run anywhere but
// in the page's own global, the last three change nothing for the page.
// They run once per document, on the first visit to the site too: the
// timer booster (`nano-stb`, any delay) stacks, so a timer's delay tells.
//
// Served from a name resolving to the loopback server (Gecko's
// network.dns.localDomains): EasyList turns generic cosmetic filtering off on
// 127.0.0.1 and localhost (`@@://127.0.0.1$generichide`).

const COSMETIC_HOST = 'uxp-cosmetic.test';
// Sites of frames in the test site's pages, and a trusted one's.
const FRAMED_HOST = 'uxp-framed.test';
const TRUSTED_HOST = 'uxp-trusted.test';
// A site with a :style() filter which shows an element a generic filter hides.
const STYLED_HOST = 'uxp-styled.test';

const COSMETIC_FILTERS = [
    `${COSMETIC_HOST}##.uxp-ad`,
    '##.uxp-generic-ad',
    // Highly generic: neither a class nor an id.
    '##[data-uxp-high-generic-ad]',
    // For an element the logger's check adds.
    '##.uxp-generic-late',
    // Names neither the class nor the id by which the generic one hides it.
    `${STYLED_HOST}##div[data-uxp-styled]:style(display: block !important)`,
    // Hides: the test site keeps the shared sheets.
    `${COSMETIC_HOST}##.uxp-styled-hidden:style(display: none !important; top: 0 !important)`,
    `${COSMETIC_HOST}##.uxp-proc:has-text(sponsored)`,
    `${COSMETIC_HOST}##+js(set-constant, uxpScriptletValue, true)`,
    `${COSMETIC_HOST}##+js(set, uxpPlayer.adPlacements, undefined)`,
    `${COSMETIC_HOST}##+js(json-prune, uxpAdPlacements)`,
    `${COSMETIC_HOST}##+js(json-prune-fetch-response, uxpAdPlacements, , propsToMatch, /uxp-player)`,
    `${COSMETIC_HOST}##+js(nano-stb, uxpTimer, *, 0.25)`,
    // A trusted scriptlet (user filters are trusted in this scenario): its
    // `when-visible:` lookup waits for the button's reveal.
    `${COSMETIC_HOST}##+js(trusted-click-element, when-visible:#uxpButton)`,
    // For the frames of the test site's pages, whatever their site; for
    // sites by a regex.
    `${COSMETIC_HOST}>>##+js(set-constant, uxpAncestorValue, true)`,
    '/^uxp-cosm[a-z]+\\.test$/##+js(set-constant, uxpRegexValue, true)',
    // For those frames too, but not on the framed site.
    `${COSMETIC_HOST}>>##+js(set-constant, uxpExceptedValue, true)`,
    `${FRAMED_HOST}#@#+js(set-constant, uxpExceptedValue, true)`,
];

// What each document's first script sees of the scriptlets. A 2000 ms
// timer, boosted by 1/4 per run of the scriptlets, fires after 500 ms if
// they ran once, 125 ms if twice (a busy machine only delays timers): one
// set by that first script, another once the document has loaded, which
// a late second run would boost too.
const SCRIPTLET_RECORDER = `{
const results = document.documentElement.dataset;
results.scriptlet = String(window.uxpScriptletValue);
window.uxpPlayer = { adPlacements: [ 1 ], videoDetails: {} };
results.nested = String(window.uxpPlayer.adPlacements);
results.jsonParse = JSON.stringify(JSON.parse('{"uxpAdPlacements":[1],"ok":1}'));
fetch('/uxp-player').then(r => r.text()).then(
    text => { results.fetch = text; },
    error => { results.fetch = String(error); }
);
const timeRuns = key => {
    const start = performance.now();
    setTimeout(function uxpTimer() {
        const ms = performance.now() - start;
        results[key] = ms < 300 ? 'twice' : ms < 1200 ? 'once' : 'not at all';
    }, 2000);
};
timeRuns('runs');
window.addEventListener('load', ( ) => { timeRuns('runsAfterLoad'); });
}`;

const cosmeticRoutes = function(path) {
    // With a nonce, the document has a CSP allowing only scripts with it:
    // no inline <script> without it, no eval().
    const html = (title, body, nonce = '') => ({
        type: 'text/html; charset=utf-8',
        headers: nonce !== '' ? [ `Content-Security-Policy: script-src 'nonce-${nonce}'` ] : [],
        body: `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>.uxp-ad, .uxp-generic-ad, [data-uxp-high-generic-ad], .uxp-proc, .uxp-ok { display: block !important; }</style>
<script${nonce !== '' ? ` nonce="${nonce}"` : ''}>${SCRIPTLET_RECORDER}</script>
</head><body>${body}</body></html>`,
    });
    const ad = '<div id="specific" class="uxp-ad">ad</div>';
    switch ( path ) {
    case '/cosmetic.html':
        return html('uxp-cosmetic', `<div id="ok" class="uxp-ok">ok</div>
${ad}
<div id="generic" class="uxp-generic-ad">ad</div>
<div id="highGeneric" data-uxp-high-generic-ad>ad</div>
<div id="procedural" class="uxp-proc">sponsored</div>
<div id="procOk" class="uxp-proc">article</div>
<iframe id="frame" src="/cosmetic-frame.html"></iframe>
<iframe id="cspFrame" src="/cosmetic-csp-frame.html"></iframe>
<iframe id="blankWritten"></iframe>
<iframe id="blankDOM"></iframe>
<button id="uxpButton" style="visibility: hidden">button</button>
<script>
// Revealed half a second in: a click before that came too early.
{
    const button = document.getElementById('uxpButton');
    let revealed = false;
    button.addEventListener('click', ( ) => {
        document.documentElement.dataset.click = revealed ? 'once visible' : 'while hidden';
    });
    setTimeout(( ) => {
        revealed = true;
        button.style.visibility = 'visible';
    }, 500);
}
{
    const doc = document.getElementById('blankWritten').contentDocument;
    doc.open();
    doc.write('<!doctype html><html><body>${ad}</body></html>');
    doc.close();
}
// Gecko replaces a new frame's initial about:blank document once it loads.
{
    const frame = document.getElementById('blankDOM');
    frame.addEventListener('load', ( ) => {
        frame.contentDocument.body.innerHTML = '${ad}';
    }, { once: true });
}
</script>`);
    case '/cosmetic-frame.html':
        return html('uxp-cosmetic-frame', `<div id="ok" class="uxp-ok">ok</div>${ad}`);
    case '/cosmetic-csp-frame.html':
        return html('uxp-cosmetic-csp-frame', '<div id="ok" class="uxp-ok">ok</div>', 'uxp');
    case '/styled.html':
        return html('uxp-styled', `<div id="styled" class="uxp-generic-ad" data-uxp-styled>shown</div>
<div id="generic" class="uxp-generic-ad">ad</div>
<div id="highGeneric" data-uxp-high-generic-ad>ad</div>`);
    case '/uxp-player':
        return { type: 'application/json', body: '{"uxpAdPlacements":[1],"ok":1}' };
    // A frame of the test site, and one of another site; a trusted site's
    // page with a frame of the test site.
    case '/scriptlets.html':
        return lookupPage(`<iframe id="sameSite" src="/scriptlets-frame.html"></iframe>
<iframe id="crossSite"></iframe>
<script>document.getElementById('crossSite').src = 'http://${FRAMED_HOST}:' + location.port + '/scriptlets-frame.html';</script>`);
    case '/scriptlets-frame.html':
        return lookupPage('frame');
    case '/trusted.html':
        return lookupPage(`<iframe id="frame"></iframe>
<script>document.getElementById('frame').src = 'http://${COSMETIC_HOST}:' + location.port + '/scriptlets-frame.html';</script>`);
    default:
        return null;
    }
};

// Which scriptlets a document's first script sees: those of its site, of
// its top page's (`>>`), of a regex.
const lookupPage = body => ({
    type: 'text/html; charset=utf-8',
    body: `<!doctype html><html><head><meta charset="utf-8"><title>uxp-scriptlets</title>
<script>{
const results = document.documentElement.dataset;
results.scriptlet = String(window.uxpScriptletValue);
results.ancestor = String(window.uxpAncestorValue);
results.regex = String(window.uxpRegexValue);
results.excepted = String(window.uxpExceptedValue);
}</script>
</head><body>${body}</body></html>`,
});

// Firefox's: a frame's top page is the test site's, a page is not its own
// top page; an exception for a site; and none in a trusted page. UXP has no
// location.ancestorOrigins, which scriptlets read: given by the layer
// (uxp-scriptlets.js).
const SCRIPTLET_LOOKUP_EXPECTED = {
    page: { scriptlet: 'true', ancestor: 'undefined', regex: 'true', excepted: 'undefined' },
    sameSite: { scriptlet: 'true', ancestor: 'true', regex: 'true', excepted: 'true' },
    crossSite: { scriptlet: 'undefined', ancestor: 'true', regex: 'undefined', excepted: 'undefined' },
    inTrustedPage: { scriptlet: 'undefined', ancestor: 'undefined', regex: 'undefined', excepted: 'undefined' },
};

const checkScriptletLookup = async function(µb, port) {
    const state = doc => {
        const results = doc && doc.documentElement ? doc.documentElement.dataset : {};
        return Object.fromEntries([ 'scriptlet', 'ancestor', 'regex', 'excepted' ].map(key =>
            [ key, results[key] === undefined ? 'missing' : results[key] ]
        ));
    };
    const frameDoc = (doc, id) => {
        const frame = doc.getElementById(id);
        return frame ? frame.contentDocument : null;
    };
    const out = {};
    const page = await openTab(`http://${COSMETIC_HOST}:${port}/scriptlets.html`);
    const read = ( ) => ({
        page: state(page.doc),
        sameSite: state(frameDoc(page.doc, 'sameSite')),
        crossSite: state(frameDoc(page.doc, 'crossSite')),
    });
    try {
        await waitFor(( ) => JSON.stringify(read()).includes('missing') === false, 10000, 'the frames');
    } catch {
    }
    Object.assign(out, read());
    page.close();
    const trustedURL = `http://${TRUSTED_HOST}:${port}/trusted.html`;
    µb.toggleTrustedStatus(trustedURL, 'site', true);
    try {
        // uBO hears of the change by a broadcast.
        await sleep(500);
        const trusted = await openTab(trustedURL);
        try {
            await waitFor(( ) => JSON.stringify(state(frameDoc(trusted.doc, 'frame'))).includes('missing') === false, 10000, 'the frame');
        } catch {
        }
        out.inTrustedPage = state(frameDoc(trusted.doc, 'frame'));
        trusted.close();
    } finally {
        µb.toggleTrustedStatus(trustedURL, 'site', false);
    }
    return out;
};

// Should the browser stop sharing style rules between documents, the layer
// tells uBO (SharedSheets in api-content.js): pages then get the generic
// filters as uBO gives them without shared sheets, in sheets of their own.
const SHEETS_NOT_SHARED_EXPECTED = {
    generic: 'hidden',
    genericBy: 'own sheet',
    highGeneric: 'hidden',
    highGenericBy: 'own sheet',
};

const checkSheetsNotShared = async function(ext, port) {
    ext.contentScripts.sharedSheets.onNotShared.fire();
    const page = await openTab(`http://${COSMETIC_HOST}:${port}/cosmetic.html`);
    const expected = JSON.stringify(SHEETS_NOT_SHARED_EXPECTED);
    const stateOf = ( ) => {
        const { page: state } = cosmeticState(page.doc);
        return Object.fromEntries(Object.keys(SHEETS_NOT_SHARED_EXPECTED).map(key => [ key, state[key] ]));
    };
    try {
        await waitFor(( ) => JSON.stringify(stateOf()) === expected, 15000, 'the generic filters without shared sheets');
    } catch {
    }
    const out = stateOf();
    page.close();
    return out;
};

// A site with a :style() filter which shows what a generic filter hides: its
// pages get the generic filters as uBO gives them without shared sheets, at
// the user level as that filter, where it wins (see uxp-shared-generics.js).
const STYLE_SHOWS_EXPECTED = {
    styled: 'shown',
    generic: 'hidden',
    genericBy: 'own sheet',
    highGeneric: 'hidden',
    highGenericBy: 'own sheet',
};

const checkStyleShows = async function(port) {
    const page = await openTab(`http://${STYLED_HOST}:${port}/styled.html`);
    const stateOf = ( ) => ({
        styled: displayOf(page.doc, 'styled'),
        generic: displayOf(page.doc, 'generic'),
        genericBy: hidingSheetOf(page.doc, 'generic'),
        highGeneric: displayOf(page.doc, 'highGeneric'),
        highGenericBy: hidingSheetOf(page.doc, 'highGeneric'),
    });
    const expected = JSON.stringify(STYLE_SHOWS_EXPECTED);
    try {
        await waitFor(( ) => JSON.stringify(stateOf()) === expected, 15000, 'the :style() filter');
    } catch {
    }
    const out = stateOf();
    page.close();
    return out;
};

// The logger open: pages keep the shared sheets, and the logger lists the
// generic filters which hit them, the shared sheets' and one added late, from
// a survey which injects nothing (report() in contentscript.js) and which
// stops when the logger closes (uBO tells the pages, as here).
const LOGGER_EXPECTED = {
    genericBy: 'shared sheet',
    highGenericBy: 'shared sheet',
    loggedGeneric: true,
    loggedHighGeneric: true,
    loggedLate: true,
    surveyedWhileOpen: true,
    surveyedAfterClose: false,
};

const checkLoggerOpen = async function(bgWindow, ext, port) {
    const page = Cu.waiveXrays(bgWindow);
    const { listeners } = page.vAPI.messaging;
    const ask = async (channel, msg) => plain(await listeners.get(channel).fn(
        Cu.cloneInto(msg, page),
        Cu.cloneInto({}, page)
    ));
    // Reading empties the logger's buffer: what each read gives is kept.
    const ownerId = 271828;
    const logged = new Set();
    let tabId;
    const read = async ( ) => {
        const r = await ask('loggerUI', { what: 'readAll', ownerId });
        for ( const entry of r && r.entries || [] ) {
            let details;
            try { details = JSON.parse(entry); } catch { continue; }
            if ( details.realm !== 'cosmetic' || details.tabId !== tabId ) { continue; }
            logged.add(details.filter.raw);
        }
    };
    // The page's surveys: uBO's for the logger only (they inject nothing).
    const handler = listeners.get('contentscript');
    const handle = handler.fn;
    let surveys = 0;
    handler.fn = Cu.exportFunction((msg, sender) => {
        if (
            msg.what === 'retrieveGenericCosmeticSelectors' &&
            msg.dontInject === true && sender.tabId === tabId
        ) {
            surveys += 1;
        }
        return handle(msg, sender);
    }, page);
    const out = {};
    let tab;
    try {
        await read();
        tab = await openTab(`http://${COSMETIC_HOST}:${port}/cosmetic.html`);
        tabId = ext.tabTracker.getId(tab.tab.linkedBrowser);
        // As waitFor(), the logger read in between.
        const until = async test => {
            const deadline = Date.now() + 15000;
            for (;;) {
                await read();
                if ( test() || Date.now() > deadline ) { return; }
                await sleep(250);
            }
        };
        await until(( ) =>
            logged.has('##.uxp-generic-ad') && logged.has('##[data-uxp-high-generic-ad]')
        );
        out.genericBy = hidingSheetOf(tab.doc, 'generic');
        out.highGenericBy = hidingSheetOf(tab.doc, 'highGeneric');
        out.loggedGeneric = logged.has('##.uxp-generic-ad');
        out.loggedHighGeneric = logged.has('##[data-uxp-high-generic-ad]');
        const add = className => {
            const div = tab.doc.createElement('div');
            div.className = className;
            div.textContent = 'ad';
            tab.doc.body.appendChild(div);
        };
        add('uxp-generic-late');
        await until(( ) => logged.has('##.uxp-generic-late'));
        out.loggedLate = logged.has('##.uxp-generic-late');
        out.surveyedWhileOpen = surveys !== 0;
        await callBackground(bgWindow, 'tabs.sendMessage', tabId, { broadcast: true, what: 'loggerDisabled' });
        await sleep(500);
        const before = surveys;
        add('uxp-after-close');
        await sleep(1500);
        out.surveyedAfterClose = surveys !== before;
    } catch (ex) {
        out.error = String(ex);
    } finally {
        handler.fn = handle;
        await ask('loggerUI', { what: 'releaseView', ownerId });
        if ( tab ) { tab.close(); }
    }
    return out;
};

// As SCRIPTLET_RECORDER records it, with the scriptlets at work.
const SCRIPTLETS_EXPECTED = {
    scriptlet: 'true',
    nested: 'undefined',
    jsonParse: '{"ok":1}',
    fetch: '{"ok":1}',
    runs: 'once',
    runsAfterLoad: 'once',
};

const COSMETIC_EXPECTED = {
    page: {
        ok: 'shown',
        specific: 'hidden',
        generic: 'hidden',
        genericBy: 'shared sheet',
        highGeneric: 'hidden',
        highGenericBy: 'shared sheet',
        agentRules: 'shared',
        procedural: 'hidden',
        proceduralOther: 'shown',
        ...SCRIPTLETS_EXPECTED,
        click: 'once visible',
    },
    frame: { ok: 'shown', specific: 'hidden', ...SCRIPTLETS_EXPECTED },
    cspFrame: { ...SCRIPTLETS_EXPECTED },
    aboutBlankWritten: { specific: 'hidden' },
    aboutBlankDOM: { specific: 'hidden' },
};

// Where the rule hiding an element is: uBO's generic filters are in sheets
// all pages share (see SharedSheets in api-content.js), which a document has
// as they are, named by a comment.
const hidingSheetOf = function(doc, id) {
    const el = doc && doc.getElementById(id);
    if ( !el ) { return 'missing'; }
    const inspector = Cc['@mozilla.org/inspector/dom-utils;1'].getService(Ci.inIDOMUtils);
    const rules = inspector.getCSSStyleRules(el);
    let out = 'none';
    for ( let i = 0; rules && i < rules.Count(); i++ ) {
        const rule = rules.GetElementAt(i).QueryInterface(Ci.nsIDOMCSSStyleRule);
        if ( /display:\s*none/.test(rule.cssText) === false ) { continue; }
        // Only the layer's preloaded agent sheets have a blob: address
        // (agentSheetOf(), api-content.js).
        const sheet = rule.parentStyleSheet;
        if ( sheet && /^blob:/.test(sheet.href || '') ) { return 'shared sheet'; }
        out = 'own sheet';
    }
    return out;
};

// Whether Gecko files a document's agent-level rules, the shared sheets'
// among them, once for it and the other documents with the same agent
// sheets (here, its frames): what makes the shared sheets cheap. A future
// UXP may stop doing so; the layer checks it too, its own way (see
// SharedSheets in api-content.js).
const agentRulesOf = function(doc) {
    try {
        const shared = doc.defaultView
            .QueryInterface(Ci.nsIInterfaceRequestor)
            .getInterface(Ci.nsIDOMWindowUtils)
            .hasRuleProcessorUsedByMultipleStyleSets(Ci.nsIStyleSheetService.AGENT_SHEET);
        return shared ? 'shared' : 'own';
    } catch (ex) {
        return String(ex);
    }
};

const displayOf = function(doc, id) {
    const el = doc && doc.getElementById(id);
    if ( !el ) { return 'missing'; }
    return doc.defaultView.getComputedStyle(el).display === 'none' ? 'hidden' : 'shown';
};

const cosmeticState = function(doc) {
    const scriptlets = d => {
        const results = d && d.documentElement ? d.documentElement.dataset : {};
        return Object.fromEntries(Object.keys(SCRIPTLETS_EXPECTED).map(key =>
            [ key, results[key] === undefined ? 'missing' : results[key] ]
        ));
    };
    const frameDoc = id => {
        const frame = doc.getElementById(id);
        return frame ? frame.contentDocument : null;
    };
    const frame = frameDoc('frame');
    return {
        page: {
            ok: displayOf(doc, 'ok'),
            specific: displayOf(doc, 'specific'),
            generic: displayOf(doc, 'generic'),
            genericBy: hidingSheetOf(doc, 'generic'),
            highGeneric: displayOf(doc, 'highGeneric'),
            highGenericBy: hidingSheetOf(doc, 'highGeneric'),
            agentRules: agentRulesOf(doc),
            procedural: displayOf(doc, 'procedural'),
            proceduralOther: displayOf(doc, 'procOk'),
            ...scriptlets(doc),
            click: doc.documentElement.dataset.click || 'missing',
        },
        frame: {
            ok: displayOf(frame, 'ok'),
            specific: displayOf(frame, 'specific'),
            ...scriptlets(frame),
        },
        cspFrame: scriptlets(frameDoc('cspFrame')),
        aboutBlankWritten: { specific: displayOf(frameDoc('blankWritten'), 'specific') },
        aboutBlankDOM: { specific: displayOf(frameDoc('blankDOM'), 'specific') },
    };
};

const API_EXPECTED = {
    executeScriptCode: { value: [ 'uxp-cosmetic' ] },
    // The page, its frame, its CSP frame, its two about:blank frames.
    executeScriptAllFrames: 5,
    executeScriptFile: { value: [ false ] },
    // A Promise's settled value, as in Firefox.
    executeScriptPromise: { value: [ 42 ] },
    sendMessageNoReceiver: { error: 'Could not establish connection. Receiving end does not exist.' },
    get sendMessage() { return { value: { echo: 42, senderId: addonData.id } }; },
    connect: { value: { echo: 7, name: 'uxp-test' } },
    insertCSS: 'none',
    removeCSS: 'block',
    insertSharedCSS: 'none',
    removeSharedCSS: 'block',
    callback: '1 tab(s)',
    callbackLastError: { tab: 'undefined', lastError: 'Invalid tab ID: -1' },
    lastErrorAfterCallback: 'undefined',
};

// What each content script has done: style sheets inserted, and the state of
// uBO's content-side components (null: disabled by uBO).
const contentScriptStates = ext => Array.from(ext.contexts.values())
    .filter(c => c.isContentScript && c.unloaded === false)
    .map(c => {
        const vAPI = Cu.waiveXrays(c.sandbox).vAPI;
        const state = v => v === null ? 'off' : v === undefined ? 'none' : 'on';
        // typeof: `instanceof Object` does not hold across compartments.
        const parts = typeof vAPI === 'object' && vAPI !== null
            ? [ 'bootstrap', 'domFilterer', 'domSurveyor', 'domWatcher' ]
                .map(name => `${name} ${state(vAPI[name])}`).join(', ')
            : 'no vAPI';
        return `${c.url} (frame ${c.frameId}): ${c.sheets.length} sheet(s); ${parts}`;
    });

const verdicts = (actual, expected) => Object.fromEntries(
    Object.keys(expected).map(key => {
        const json = JSON.stringify(actual[key]);
        return [ key, json === JSON.stringify(expected[key]) ? 'PASS' : `FAIL: ${json}` ];
    })
);

// Calls the background page's browser.* API as the page itself would, e.g.
// 'privacy.network.networkPredictionEnabled.get'; settles with { value } or
// { error }.
const callBackground = function(bgWindow, path, ...args) {
    const page = Cu.waiveXrays(bgWindow);
    const names = path.split('.');
    const method = names.pop();
    const target = names.reduce((object, name) => object[name], page.browser);
    return new Promise(resolve => {
        try {
            target[method](...args.map(a => Cu.cloneInto(a, page))).then(
                Cu.exportFunction(value => { resolve({ value: plain(value) }); }, page),
                Cu.exportFunction(error => { resolve({ error: String(error && error.message) }); }, page)
            );
        } catch (ex) {
            resolve({ error: String(ex && ex.message || ex) });
        }
    });
};

const checkContentAPIs = async function(bgWindow, tabId, doc) {
    const page = Cu.waiveXrays(bgWindow);
    const call = (path, ...args) => callBackground(bgWindow, path, ...args);
    const out = {};
    out.executeScriptCode = await call('tabs.executeScript', tabId, { code: 'document.title' });
    out.executeScriptAllFrames = await call('tabs.executeScript', tabId, {
        code: 'location.href',
        allFrames: true,
        matchAboutBlank: true,
    });
    // uBO's own check: runs in the sandbox of the declared content scripts.
    out.executeScriptFile = await call('tabs.executeScript', tabId, {
        file: '/js/scriptlets/should-inject-contentscript.js',
    });
    out.executeScriptPromise = await call('tabs.executeScript', tabId, {
        code: 'new Promise(resolve => { setTimeout(( ) => { resolve(42); }, 10); })',
    });
    out.sendMessageNoReceiver = await call('tabs.sendMessage', tabId, { ping: 1 });
    await call('tabs.executeScript', tabId, { code: `
        browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
            sendResponse({ echo: message.ping, senderId: sender.id });
        });
        browser.runtime.onConnect.addListener(port => {
            port.onMessage.addListener(message => {
                port.postMessage({ echo: message.ping, name: port.name });
            });
        });
        0;` });
    out.sendMessage = await call('tabs.sendMessage', tabId, { ping: 42 });
    out.connect = await new Promise(resolve => {
        const port = page.browser.tabs.connect(tabId, Cu.cloneInto({ name: 'uxp-test' }, page));
        port.onMessage.addListener(Cu.exportFunction(message => {
            resolve({ value: plain(message) });
            port.disconnect();
        }, page));
        port.onDisconnect.addListener(Cu.exportFunction(( ) => {
            resolve({ error: 'disconnected' });
        }, page));
        port.postMessage(Cu.cloneInto({ ping: 7 }, page));
        setTimeout(( ) => { resolve({ error: 'timed out' }); }, 5000);
    });
    // A user-origin sheet beats the page's `!important`, and goes away.
    const css = { code: '#ok { display: none !important; }', cssOrigin: 'user' };
    const okDisplay = ( ) => doc.defaultView.getComputedStyle(doc.getElementById('ok')).display;
    await call('tabs.insertCSS', tabId, css);
    out.insertCSS = okDisplay();
    await call('tabs.removeCSS', tabId, css);
    out.removeCSS = okDisplay();
    // The same, from a shared sheet (uxp.registerSheet()), named in `code`.
    const shared = { code: page.browser.uxp.registerSheet('#ok { display: none !important; }') };
    await call('tabs.insertCSS', tabId, shared);
    out.insertSharedCSS = okDisplay();
    await call('tabs.removeCSS', tabId, shared);
    out.removeSharedCSS = okDisplay();
    page.browser.uxp.unregisterSheet(shared.code);
    // Chrome's callback form, and runtime.lastError.
    out.callback = await new Promise(resolve => {
        page.chrome.tabs.query(
            Cu.cloneInto({ active: true, currentWindow: true }, page),
            Cu.exportFunction(tabs => { resolve(`${tabs.length} tab(s)`); }, page)
        );
    });
    out.callbackLastError = await new Promise(resolve => {
        page.chrome.tabs.get(-1, Cu.exportFunction(tab => {
            const error = page.chrome.runtime.lastError;
            resolve({ tab: String(tab), lastError: error ? String(error.message) : 'none' });
        }, page));
    });
    out.lastErrorAfterCallback = String(page.chrome.runtime.lastError);
    return out;
};

const runCosmetic = async function() {
    const report = {};
    let failure = null;
    const server = new TestServer(cosmeticRoutes);
    server.start();
    try {
        const { ext, bgWindow, µb, frameManager } = await whenUBOReady();
        // Navigation events of the test tab, as uBO receives them.
        report.navigation = [];
        const recorder = {
            unloaded: false,
            callOnUnload() {},
            forgetOnUnload() {},
            cloneOut: value => value,
            callPage: (fn, args) => fn(...args),
        };
        for ( const name of [ 'onBeforeNavigate', 'onCommitted' ] ) {
            ext.tabTracker.navigationEvents[name].addListener(recorder, details => {
                report.navigation.push(`${name} frame ${details.frameId}: ${details.url}`);
            });
        }
        // The notifications content scripts start from, for the test page's
        // documents (about:blank ones have the page's principal).
        report.documents = [];
        const documentObserver = {
            observe(subject, topic) {
                const doc = topic === 'document-element-inserted' ? subject : subject.document;
                if ( !doc || doc.nodePrincipal.origin.includes(COSMETIC_HOST) === false ) { return; }
                const win = doc.defaultView;
                const utils = win && win.QueryInterface(Ci.nsIInterfaceRequestor)
                    .getInterface(Ci.nsIDOMWindowUtils);
                report.documents.push([
                    topic,
                    utils ? `frame ${win.top === win ? 0 : utils.outerWindowID}` : 'no window',
                    utils ? `inner ${utils.currentInnerWindowID}` : '',
                    doc.documentURI,
                    doc.documentElement ? '' : '(no root yet)',
                ].join(' '));
            },
        };
        const documentTopics = [ 'document-element-inserted', 'content-document-global-created' ];
        for ( const topic of documentTopics ) {
            Services.obs.addObserver(documentObserver, topic, false);
        }
        const page = await openTab(`http://${COSMETIC_HOST}:${server.port}/cosmetic.html`);
        const { doc } = page;
        // Content scripts work asynchronously: wait for the expected state,
        // then report what there is.
        const expected = JSON.stringify(COSMETIC_EXPECTED);
        try {
            await waitFor(( ) => JSON.stringify(cosmeticState(doc)) === expected, 15000, 'the cosmetic filters');
        } catch {
        }
        for ( const topic of documentTopics ) {
            Services.obs.removeObserver(documentObserver, topic);
        }
        report.cosmetic = cosmeticState(doc);
        // The layer's own check of the same, 10 s after uBO's first shared
        // sheet.
        const { sharedSheets } = ext.contentScripts;
        try {
            await waitFor(( ) => sharedSheets.verdict !== null, 20000, 'the shared sheets check');
        } catch {
        }
        report.sheetsChecked = String(sharedSheets.verdict);
        report.requestIdleCallback = typeof Cu.waiveXrays(doc.defaultView).requestIdleCallback;
        report.contentScripts = contentScriptStates(ext);
        const tabId = ext.tabTracker.getId(page.tab.linkedBrowser);
        // The frames uBO knows of in the tab: it filters only those.
        const tabData = frameManager.tabDict.get(tabId);
        report.uboFrames = tabData
            ? Array.from(tabData.frameDict, ([ frameId, frame ]) => `${frameId}: ${frame.url}`)
            : null;
        report.api = await checkContentAPIs(bgWindow, tabId, doc);
        page.close();
        report.scriptletLookup = await checkScriptletLookup(µb, server.port);
        report.styleShows = await checkStyleShows(server.port);
        // uBO turns its logger off once it is left unread for 30 s: the
        // check after this one runs with it on, as pages do then.
        report.logger = await checkLoggerOpen(bgWindow, ext, server.port);
        // Last: it lasts the session.
        report.sheetsNotShared = await checkSheetsNotShared(ext, server.port);
    } catch (ex) {
        failure = String(ex);
    }
    server.stop();
    const api = report.api && Object.assign({}, report.api, {
        executeScriptAllFrames: report.api.executeScriptAllFrames.value
            ? report.api.executeScriptAllFrames.value.length
            : report.api.executeScriptAllFrames,
    });
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        cosmetic: report.cosmetic && verdicts(report.cosmetic, COSMETIC_EXPECTED),
        scriptletLookup: report.scriptletLookup &&
            verdicts(report.scriptletLookup, SCRIPTLET_LOOKUP_EXPECTED),
        sheetsChecked: report.sheetsChecked === 'shared' ? 'PASS' : `FAIL: ${report.sheetsChecked}`,
        sheetsNotShared: report.sheetsNotShared &&
            verdicts(report.sheetsNotShared, SHEETS_NOT_SHARED_EXPECTED),
        styleShows: report.styleShows && verdicts(report.styleShows, STYLE_SHOWS_EXPECTED),
        logger: report.logger && verdicts(report.logger, LOGGER_EXPECTED),
        api: api && verdicts(api, API_EXPECTED),
        requestIdleCallback: report.requestIdleCallback,
        contentScripts: report.contentScripts,
        uboFrames: report.uboFrames,
        ownErrors: ownErrors(consoleLines),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// UI: the toolbar button with uBO's badge; its popup, opened from the
// button and closed by the popup itself; the context menu (uBO's items,
// "Block element" starting the element picker); a keyboard shortcut set
// through commands.update(); the Options button in about:addons and
// runtime.openOptionsPage(), each opening uBO's dashboard in a tab; on Pale
// Moon, the button in the Customize Toolbar dialog's palette, then back.
// Screenshots of the toolbar and the popup go next to the report.

const UI_FILTERS = [ '||127.0.0.1^*/uxp-blocked/' ];

// Basilisk's panelview for the popup (api-ui.js); while shown, it is in a
// panelmultiview's anonymous content, which querySelector() does not search.
const POPUP_VIEW_ID = 'PanelUI-webext-ublock-uxp-button-view';

const findPopupBrowser = function(win) {
    const selector = '.ublock-uxp-popup-browser';
    const view = win.document.getElementById(POPUP_VIEW_ID);
    return win.document.querySelector(selector) || view && view.querySelector(selector);
};

// The panel a node is in, or null.
const panelOf = function(node) {
    for ( let n = node; n !== null; n = n.parentNode ) {
        if ( n.localName === 'panel' ) { return n; }
    }
    return null;
};

const uiRoutes = function(path, port) {
    if ( path !== '/ui.html' ) { return testRoutes(path, port); }
    return {
        type: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><meta charset="utf-8"><title>uxp-ui</title></head><body>
<img id="okImage" src="/ok/image.svg"><img id="adImage" src="/uxp-blocked/ad.svg">
<p><a id="subscribe" href="abp:subscribe?location=https%3A%2F%2Fexample.com%2Flist.txt&amp;title=Example">subscribe</a></p>
<div id="target" style="width: 200px; height: 100px; background: #ccc">target</div>
</body></html>`,
    };
};

// A PNG of `rect` in `target` (a chrome or a content window), drawn with
// the privileges of the browser window `win`.
const saveScreenshot = function(win, target, rect, name) {
    const canvas = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
    canvas.width = Math.max(1, Math.ceil(rect.width));
    canvas.height = Math.max(1, Math.ceil(rect.height));
    canvas.getContext('2d').drawWindow(
        target, rect.left, rect.top, rect.width, rect.height, 'rgb(255,255,255)'
    );
    const bytes = win.atob(canvas.toDataURL('image/png').split(',')[1]);
    const file = outDir.clone();
    file.append(name);
    const stream = Cc['@mozilla.org/network/file-output-stream;1']
        .createInstance(Ci.nsIFileOutputStream);
    stream.init(file, 0x02 | 0x08 | 0x20, 0o644, 0);
    const binary = Cc['@mozilla.org/binaryoutputstream;1']
        .createInstance(Ci.nsIBinaryOutputStream);
    binary.setOutputStream(stream);
    binary.writeBytes(bytes, bytes.length);
    stream.close();
    return file.path;
};

// Opens the content area's context menu on `element`; resolves with the
// labels of uBO's items in it ("menu > item" inside a submenu).
const openContextMenu = async function(win, element) {
    const menu = win.document.getElementById('contentAreaContextMenu');
    const shown = new Promise(resolve => {
        menu.addEventListener('popupshown', resolve, { once: true });
    });
    const rect = element.getBoundingClientRect();
    element.ownerDocument.defaultView
        .QueryInterface(Ci.nsIInterfaceRequestor)
        .getInterface(Ci.nsIDOMWindowUtils)
        .sendMouseEvent('contextmenu', rect.left + 5, rect.top + 5, 2, 1, 0);
    await Promise.race([ shown, sleep(5000) ]);
    const labels = [];
    const items = [];
    for ( const node of menu.querySelectorAll('[data-ublock-uxp-menu] menuitem, menuitem[data-ublock-uxp-menu], menu[data-ublock-uxp-menu]') ) {
        if ( node.localName === 'menu' ) { continue; }
        const parent = node.parentNode.parentNode;
        labels.push(parent.localName === 'menu'
            ? `${parent.getAttribute('label')} > ${node.getAttribute('label')}`
            : node.getAttribute('label'));
        items.push(node);
    }
    return { menu, labels, items };
};

const runUI = async function() {
    const report = {};
    const checks = {};
    let failure = null;
    const server = new TestServer(uiRoutes);
    server.start();
    try {
        const { ext, bgWindow, µb } = await whenUBOReady();
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const page = await openTab(`http://127.0.0.1:${server.port}/ui.html`);
        const tabId = ext.tabTracker.getId(page.tab.linkedBrowser);

        // Toolbar button and badge
        const button = await waitFor(
            ( ) => win.document.querySelector('[id="ublock-uxp-button"]'),
            10000, 'the toolbar button'
        );
        const badge = await waitFor(( ) => button.getAttribute('badge'), 10000, 'the badge')
            .catch(( ) => '');
        report.button = {
            id: button.id,
            parent: button.parentNode ? button.parentNode.id : null,
            label: button.getAttribute('label'),
            tooltip: button.getAttribute('tooltiptext'),
            badge,
            icon: button.style.getPropertyValue('--ublock-uxp-icon'),
        };
        report.badgeFromAPI = (await callBackground(bgWindow, 'browserAction.getBadgeText', { tabId })).value;
        const pageStore = µb.pageStoreFromTabId(tabId);
        report.blockedOnPage = pageStore ? pageStore.counts.blocked.any : null;
        // The count is in the tooltip, not in the button's name; "Disable
        // tooltips" takes the tooltip away.
        µb.changeUserSettings('tooltipsDisabled', true);
        await sleep(200);
        report.button.tooltipDisabled = button.hasAttribute('tooltiptext')
            ? button.getAttribute('tooltiptext')
            : 'none';
        µb.changeUserSettings('tooltipsDisabled', false);
        await sleep(200);
        report.button.tooltipBack =
            button.getAttribute('tooltiptext') === `uBlock Origin (${button.getAttribute('badge')})`;
        // The badge stays in the button.
        const badgeNode = win.document.getAnonymousElementByAttribute(button, 'class', 'toolbarbutton-badge');
        if ( badgeNode !== null ) {
            const inner = badgeNode.getBoundingClientRect();
            const outer = button.getBoundingClientRect();
            report.button.badgeInside = inner.width !== 0 &&
                inner.left >= outer.left && inner.right <= outer.right &&
                inner.top >= outer.top && inner.bottom <= outer.bottom;
        }
        const navbar = win.document.getElementById('nav-bar');
        report.toolbarScreenshot = saveScreenshot(win, win, navbar.getBoundingClientRect(), 'toolbar.png');

        const section = sectionRunner(report);

        await section('popup', async ( ) => {
            button.doCommand();
            const popupBrowser = await waitFor(( ) => findPopupBrowser(win), 5000, 'the popup'
            ).catch(ex => {
                const view = win.document.getElementById(POPUP_VIEW_ID);
                report.popupDebug = {
                    view: view ? `in ${view.parentNode && view.parentNode.id}` : 'none',
                    panels: Array.from(win.document.querySelectorAll('panel'))
                        .filter(p => p.state !== 'closed')
                        .map(p => `${p.id || p.className}: ${p.state}`),
                };
                throw ex;
            });
            const popupDoc = await waitFor(( ) => {
                const d = popupBrowser.contentDocument;
                if ( !d || d.readyState !== 'complete' || !d.body ) { return null; }
                if ( d.body.classList.contains('loading') ) { return null; }
                const hostname = d.getElementById('hostname');
                return hostname && hostname.textContent.trim() !== '' ? d : null;
            // uBO may be busy updating its lists after a first install.
            }, 30000, 'the popup page');
            await sleep(500);
            const popupRect = popupBrowser.getBoundingClientRect();
            report.popup = {
                url: popupDoc.documentURI,
                width: Math.round(popupRect.width),
                height: Math.round(popupRect.height),
                // uBO puts soft hyphens in hostnames, as line break points.
                hostname: popupDoc.getElementById('hostname').textContent.replace(/­/g, '').trim(),
                layout: popupDoc.documentElement.className,
            };
            report.popupScreenshot = saveScreenshot(win, popupDoc.defaultView, {
                left: 0, top: 0, width: popupRect.width, height: popupRect.height,
            }, 'popup.png');
            Cu.waiveXrays(popupDoc.defaultView).vAPI.closePopup();
            report.popupClosedItself = await waitFor(
                ( ) => findPopupBrowser(win) === null,
                5000, 'the popup to close'
            ).catch(( ) => false);
            report.browserWindowStillOpen = win.closed === false;
        });

        // A popup left open would take the context menu's clicks.
        for ( const panel of win.document.querySelectorAll('panel') ) {
            if ( panel.state === 'open' ) { panel.hidePopup(); }
        }

        // Context menu: on a link to subscribe to a list, then on an element
        await section('menus', async ( ) => {
            const onLink = await openContextMenu(win, page.doc.getElementById('subscribe'));
            report.menuOnSubscribeLink = onLink.labels;
            onLink.menu.hidePopup();
            await sleep(300);
            const onElement = await openContextMenu(win, page.doc.getElementById('target'));
            report.menuOnElement = onElement.labels;
            if ( onElement.items.length !== 0 ) {
                onElement.items[0].doCommand();
            }
            onElement.menu.hidePopup();
            // The page's frames from its docshell tree: since 1.77, the
            // picker's frame is in a closed shadow root, out of the page's
            // querySelectorAll() reach.
            const pageFrames = ( ) => {
                const out = [];
                const shells = page.tab.linkedBrowser.docShell.getDocShellEnumerator(
                    Ci.nsIDocShellTreeItem.typeAll,
                    Ci.nsIDocShell.ENUMERATE_FORWARDS
                );
                while ( shells.hasMoreElements() ) {
                    const shell = shells.getNext().QueryInterface(Ci.nsIDocShell);
                    const doc = shell.contentViewer && shell.contentViewer.DOMDocument;
                    if ( doc === null || doc === page.doc ) { continue; }
                    out.push(doc);
                }
                return out;
            };
            const pickerDoc = ( ) => pageFrames().find(d => d.documentURI.includes('/epicker-ui.html'));
            report.pickerStarted = await waitFor(
                ( ) => pickerDoc() !== undefined,
                10000, 'the element picker'
            ).catch(( ) => false);
            report.pageFrames = pageFrames().map(d => d.documentURI);
            // Over the whole page once loaded: uBO's sheet styles the frame
            // from outside its shadow root.
            const frame = report.pickerStarted ? pickerDoc().defaultView.frameElement : null;
            if ( frame !== null ) {
                await waitFor(( ) => frame.hasAttribute('loaded'), 5000, 'the picker shown').catch(( ) => false);
                const style = page.doc.defaultView.getComputedStyle(frame);
                const rect = frame.getBoundingClientRect();
                report.pickerFrame = {
                    position: style.position,
                    visibility: style.visibility,
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                    viewport: [ page.doc.documentElement.clientWidth, page.doc.documentElement.clientHeight ],
                    inShadowRoot: frame.parentNode !== null && frame.parentNode.nodeType === 11,
                };
            }
        });

        // Keyboard shortcut
        await section('shortcut', async ( ) => {
            report.commands = (await callBackground(bgWindow, 'commands.getAll')).value;
            report.shortcutUpdate = await callBackground(bgWindow, 'commands.update', {
                name: 'launch-logger',
                shortcut: 'Alt+Shift+L',
            });
            const key = win.document.querySelector('#ublock-uxp-commands > key');
            report.shortcutKey = key
                ? `${key.getAttribute('modifiers')} ${key.getAttribute('key')}`
                : 'none';
            if ( key ) { key.doCommand(); }
            const loggerTab = await waitFor(
                ( ) => openTabs().find(t => t.linkedBrowser.currentURI.spec.includes('logger-ui.html')),
                10000, 'the logger'
            ).catch(( ) => null);
            report.loggerOpened = loggerTab !== null;
            if ( loggerTab !== null ) {
                const loggerWindow = loggerTab.ownerGlobal;
                if ( loggerWindow.gBrowser.tabs.length === 1 ) {
                    loggerWindow.close();
                } else {
                    loggerWindow.gBrowser.removeTab(loggerTab);
                }
            }
            await callBackground(bgWindow, 'commands.reset', 'launch-logger');
            report.shortcutAfterReset = win.document.getElementById('ublock-uxp-commands') === null
                ? 'none'
                : 'still there';
        });

        // Options: about:addons' Options button opens the dashboard in a
        // tab, and so does runtime.openOptionsPage(). The dashboard keeps
        // its pane in the URL's fragment.
        await section('options', async ( ) => {
            const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
            const dashboardURL = ext.getURL('dashboard.html');
            const dashboardTabs = ( ) => openTabs().filter(t =>
                t.linkedBrowser.currentURI.specIgnoringRef === dashboardURL
            );
            // A selected dashboard tab whose page has uBO's API.
            const dashboardOpened = ( ) => waitFor(( ) => {
                const tab = dashboardTabs().find(t => t.ownerGlobal.gBrowser.selectedTab === t);
                const d = tab && tab.linkedBrowser.contentDocument;
                return d && d.readyState === 'complete' &&
                    typeof Cu.waiveXrays(d.defaultView).vAPI === 'object';
            }, 15000, 'the dashboard').catch(( ) => false);
            const closeDashboards = ( ) => {
                for ( const tab of dashboardTabs() ) {
                    tab.ownerGlobal.gBrowser.removeTab(tab);
                }
            };
            const addon = await new Promise(resolve => { AddonManager.getAddonByID(ext.id, resolve); });
            report.addonOptions = {
                inTab: addon.optionsType === AddonManager.OPTIONS_TYPE_TAB,
                isDashboard: addon.optionsURL === dashboardURL,
                type: addon.optionsType,
                url: addon.optionsURL,
            };
            const options = report.options = {};
            win.BrowserOpenAddonsMgr('addons://list/extension');
            // A generous wait: uBO's first update cycle runs about now, and
            // compiling a fresh list blocks the main thread for seconds.
            const manager = await waitFor(( ) => {
                const tab = openTabs().find(t => t.linkedBrowser.currentURI.spec.startsWith('about:addons'));
                const w = tab && tab.linkedBrowser.contentWindow;
                const view = w && w.gViewController && w.gViewController.currentViewObj;
                const item = view && typeof view.getListItemForID === 'function'
                    ? view.getListItemForID(ext.id)
                    : null;
                return item ? { tab, doc: w.document, item } : null;
            }, 30000, 'the Add-ons Manager');
            const optionsButton = manager.doc.getAnonymousElementByAttribute(
                manager.item, 'anonid', 'preferences-btn'
            );
            options.button = optionsButton === null ? 'none' : optionsButton.hidden ? 'hidden' : 'shown';
            optionsButton.doCommand();
            options.fromAddonsManager = await dashboardOpened();
            closeDashboards();
            manager.tab.ownerGlobal.gBrowser.removeTab(manager.tab);
            options.openOptionsPage = await callBackground(bgWindow, 'runtime.openOptionsPage');
            options.fromAPI = await dashboardOpened();
            closeDashboards();
        });

        // Pale Moon's Customize Toolbar dialog (a window of its own) with
        // the button in the palette: uBO's icon there, at its toolbar size;
        // back on the navigation bar, the button opens the popup.
        await section('customize', async ( ) => {
            if ( Services.appinfo.name !== 'Pale Moon' ) { return; }
            const id = 'ublock-uxp-button';
            const navbar = win.document.getElementById('nav-bar');
            const currentSet = navbar.currentSet;
            navbar.currentSet = currentSet.split(',').filter(item => item !== id).join(',');
            win.BrowserCustomizeToolbar();
            const dialog = await waitFor(( ) => {
                const w = Services.wm.getMostRecentWindow(null);
                return w && w.location.href === 'chrome://global/content/customizeToolbar.xul' &&
                    w.document.readyState === 'complete' && w.document.getElementById(id) ? w : null;
            }, 10000, 'the Customize Toolbar dialog');
            const copy = dialog.document.getElementById(id);
            const icon = dialog.document.getAnonymousElementByAttribute(copy, 'class', 'toolbarbutton-icon');
            const customize = report.customize = {
                image: dialog.getComputedStyle(copy).listStyleImage,
                iconSize: icon ? `${icon.getBoundingClientRect().width}x${icon.getBoundingClientRect().height}` : 'none',
            };
            dialog.close();
            await waitFor(( ) => dialog.closed, 5000, 'the dialog closed');
            navbar.currentSet = currentSet;
            const button = win.document.getElementById(id);
            customize.backOnNavbar = button !== null && button.parentNode === navbar;
            button.doCommand();
            customize.popupOpens = await waitFor(( ) => findPopupBrowser(win), 8000, 'the popup')
                .then(( ) => true, ( ) => false);
            win.document.getElementById(`${id}-panel`).hidePopup();
            await waitFor(( ) => findPopupBrowser(win) === null, 5000, 'the popup to go').catch(( ) => null);
        });
        page.close();
    } catch (ex) {
        failure = String(ex);
    }
    server.stop();
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { button, popup } = report;
    checks.button = pass(button && /^nav-bar/.test(button.parent || ''), button && button.parent);
    checks.buttonName = pass(button && button.label === 'uBlock Origin', button && button.label);
    checks.tooltip = pass(
        button && button.tooltip === `uBlock Origin (${button.badge})` &&
            button.tooltipDisabled === 'none' &&
            button.tooltipBack === true,
        button && [ button.tooltip, button.tooltipDisabled, button.tooltipBack ]
    );
    checks.badgeInsideButton = pass(button && button.badgeInside === true, button && button.badgeInside);
    checks.badge = pass(button && /^[1-9]\d*$/.test(button.badge) && button.badge === report.badgeFromAPI,
        button && [ button.badge, report.badgeFromAPI ]);
    checks.popup = pass(popup && popup.hostname === '127.0.0.1' && popup.width > 100 && popup.height > 100, popup);
    checks.popupClosedItself = pass(report.popupClosedItself === true && report.browserWindowStillOpen, report.popupClosedItself);
    checks.menuOnSubscribeLink = pass((report.menuOnSubscribeLink || []).length === 2, report.menuOnSubscribeLink);
    checks.menuOnElement = pass((report.menuOnElement || []).length === 1, report.menuOnElement);
    checks.pickerStarted = pass(report.pickerStarted === true, report.pickerStarted);
    const pf = report.pickerFrame;
    checks.pickerCoversPage = pass(
        pf !== undefined && pf.position === 'fixed' && pf.visibility === 'visible' &&
            pf.width >= pf.viewport[0] && pf.height >= pf.viewport[1],
        pf
    );
    checks.commands = pass(Array.isArray(report.commands) && report.commands.length === 8, report.commands);
    checks.shortcut = pass(report.shortcutKey === 'alt,shift L' && report.loggerOpened, [ report.shortcutKey, report.loggerOpened ]);
    checks.shortcutReset = pass(report.shortcutAfterReset === 'none', report.shortcutAfterReset);
    const { addonOptions, options = {} } = report;
    checks.addonOptions = pass(addonOptions && addonOptions.inTab && addonOptions.isDashboard && options.button === 'shown',
        [ addonOptions, options.button ]);
    checks.optionsButton = pass(options.fromAddonsManager === true, options.fromAddonsManager);
    checks.openOptionsPage = pass(options.openOptionsPage && options.openOptionsPage.error === undefined &&
        options.fromAPI === true, [ options.openOptionsPage, options.fromAPI ]);
    if ( Services.appinfo.name === 'Pale Moon' ) {
        const { customize } = report;
        checks.customizeDialog = pass(customize && /^url\("moz-extension:/.test(customize.image) &&
            customize.iconSize === '16x16' && customize.backOnNavbar && customize.popupOpens, customize);
    }
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        customize: report.customize,
        button: report.button,
        popup: report.popup,
        options: report.options,
        menuOnSubscribeLink: report.menuOnSubscribeLink,
        menuOnElement: report.menuOnElement,
        sectionErrors: report.errors,
        popupDebug: report.popupDebug,
        pageFrames: report.pageFrames,
        screenshots: [ report.toolbarScreenshot, report.popupScreenshot ].filter(Boolean),
        ownErrors: ownErrors(consoleLines),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Popup: in each place its button can be (Basilisk: the navigation bar,
// the menu panel, the overflow panel; Pale Moon: the navigation bar), light
// and dark, at its widest (firewall pane shown). The whole page shows (no
// panel clips it), the panel has no frame of its own color around it and
// an arrow of the page's color; the popup goes with its panel. Captures of
// each, to look at. Then on a screen too small for it, which everything
// drawn larger makes of this one: all of the popup is on the screen, and
// what does not fit scrolls into view. Once open, it stays as it is.

// As high as the popup's screen is made, in CSS pixels
const SMALL_SCREEN_HEIGHT = 400;

// Whether the popup's last hostname and the last item of its main pane can
// be scrolled into the part of it which its panel shows; and where that is.
const popupReach = function(browser, panel) {
    const { contentWindow, contentDocument } = browser;
    const { top, bottom } = browser.getBoundingClientRect();
    const end = Math.min(bottom, panel.getBoundingClientRect().bottom) - top;
    const lastOf = selector => Array.from(contentDocument.querySelectorAll(selector))
        .filter(node => node.offsetHeight !== 0)
        .pop();
    const canScroll = node => /^(auto|scroll)$/.test(contentWindow.getComputedStyle(node).overflowY);
    const isReached = node => {
        if ( canScroll(contentDocument.body) ) { contentWindow.scrollTo(0, 1e6); }
        for ( let n = node.parentElement; n !== null; n = n.parentElement ) {
            if ( canScroll(n) ) { n.scrollTop = 1e6; }
        }
        const rect = node.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= end + 1;
    };
    const hostname = isReached(lastOf('#firewall > div'));
    // The main pane is above the hostnames when the popup is narrow: its
    // last item is not the page's last.
    contentWindow.scrollTo(0, 0);
    const item = lastOf('#moreOrLess');
    item.scrollIntoView(false);
    const { bottom: itemBottom } = item.getBoundingClientRect();
    return { hostname, item: itemBottom > 0 && itemBottom <= end + 1, end: Math.round(end) };
};

const runPopup = async function() {
    const report = { cases: {} };
    const server = new TestServer(uiRoutes);
    server.start();
    const isBasilisk = Services.appinfo.name === 'Basilisk';
    let CUI = null;
    if ( isBasilisk ) {
        ({ CustomizableUI: CUI } = Cu.import('resource:///modules/CustomizableUI.jsm', {}));
    }
    const buttonId = 'ublock-uxp-button';
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    const doc = win.document;

    const place = async where => {
        if ( isBasilisk === false ) { return; }
        CUI.addWidgetToArea(buttonId, where === 'menu-panel' ? CUI.AREA_PANEL : CUI.AREA_NAVBAR);
        if ( where === 'overflow' ) {
            win.restore();
            await sleep(500);
            win.resizeTo(420, 700);
            await waitFor(( ) => doc.getElementById(buttonId).getAttribute('overflowedItem') === 'true',
                5000, 'the button to overflow');
        } else if ( win.windowState !== win.STATE_MAXIMIZED ) {
            win.maximize();
            await sleep(800);
        }
    };
    const open = async ( ) => {
        if ( isBasilisk === false ) {
            doc.getElementById(buttonId).doCommand();
            return;
        }
        const group = CUI.getWidget(buttonId);
        const node = group.forWindow(win).node;
        if ( group.areaType === CUI.TYPE_MENU_PANEL ) {
            await win.PanelUI.show();
        } else if ( node.getAttribute('overflowedItem') === 'true' ) {
            await doc.getElementById('nav-bar').overflowable.show();
        }
        node.dispatchEvent(new win.CustomEvent('command', { bubbles: true, cancelable: true }));
    };
    const closeAll = ( ) => {
        for ( const panel of doc.querySelectorAll('panel') ) {
            if ( panel.state === 'open' ) { panel.hidePopup(); }
        }
        const browser = findPopupBrowser(win);
        const panel = browser && panelOf(browser);
        if ( panel && typeof panel.hidePopup === 'function' ) { panel.hidePopup(); }
    };
    const measure = async name => {
        const browser = await waitFor(( ) => findPopupBrowser(win), 8000, 'the popup');
        const popupDoc = await waitFor(( ) => {
            const d = browser.contentDocument;
            if ( !d || d.readyState !== 'complete' || !d.body ) { return null; }
            if ( d.body.classList.contains('loading') ) { return null; }
            const hostname = d.getElementById('hostname');
            return hostname && hostname.textContent.trim() !== '' ? d : null;
        }, 30000, 'the popup page');
        await sleep(1500);
        const panel = panelOf(browser);
        const anon = cls => panel && doc.getAnonymousElementByAttribute(panel, 'class', cls);
        const content = anon('panel-arrowcontent');
        const arrow = anon('panel-arrow');
        const cw = popupDoc.defaultView;
        const shown = browser.getBoundingClientRect();
        const { availTop, availHeight } = win.screen;
        const panelTop = panel ? win.mozInnerScreenY + panel.getBoundingClientRect().top : 0;
        const panelBottom = panel ? win.mozInnerScreenY + panel.getBoundingClientRect().bottom : 0;
        let sizeEvents = 0;
        const onSize = ( ) => { sizeEvents += 1; };
        browser.addEventListener('MozScrolledAreaChanged', onSize, true);
        await sleep(500);
        browser.removeEventListener('MozScrolledAreaChanged', onSize, true);
        const contentStyle = content ? win.getComputedStyle(content) : null;
        const out = {
            panel: panel ? panel.id || panel.className : 'none',
            // No width asked: fitted to its view (the menu panel).
            asked: browser.style.width !== '' ? parseFloat(browser.style.width) : 'fitted',
            view: Math.round(browser.parentNode.getBoundingClientRect().width),
            shown: Math.round(shown.width),
            viewport: `${cw.innerWidth}x${cw.innerHeight}`,
            layout: popupDoc.documentElement.className,
            pageBackground: cw.getComputedStyle(popupDoc.body).backgroundColor,
            frameBackground: contentStyle ? contentStyle.backgroundColor : null,
            framePadding: contentStyle
                ? [ 'top', 'right', 'bottom', 'left' ].map(side => contentStyle.getPropertyValue(`padding-${side}`)).join(' ')
                : null,
            arrow: arrow ? win.getComputedStyle(arrow).listStyleImage.slice(0, 32) : null,
            screen: `${availTop} to ${availTop + availHeight}`,
            panelOnScreen: `${Math.round(panelTop)} to ${Math.round(panelBottom)}`,
            cutOff: Math.round(shown.bottom - (panelBottom - win.mozInnerScreenY)),
            offScreen: panelTop < availTop - 1 || panelBottom > availTop + availHeight + 1,
            sizeEvents,
            reach: popupReach(browser, panel),
        };
        out.capture = await captureScreen(`popup-${name.replace(/ /g, '-')}.png`);
        closeAll();
        out.closed = await waitFor(( ) => findPopupBrowser(win) === null, 5000, 'the popup to go')
            .catch(( ) => false);
        await sleep(500);
        return out;
    };

    try {
        const { bgWindow } = await whenUBOReady();
        win.maximize();
        await sleep(1000);
        await openTab(`http://127.0.0.1:${server.port}/ui.html`);
        await callUBO(bgWindow, 'changeUserSettings', 'advancedUserEnabled', true);
        await callUBO(bgWindow, 'changeUserSettings', 'popupPanelSections', 31);
        const places = isBasilisk ? [ 'nav-bar', 'menu-panel', 'overflow' ] : [ 'nav-bar' ];
        const run = async (where, how) => {
            const name = `${where} ${how}`;
            try {
                await place(where);
                await open();
                report.cases[name] = await measure(name);
            } catch (ex) {
                report.cases[name] = { error: String(ex) };
                closeAll();
                await sleep(500);
            }
        };
        for ( const where of places ) {
            for ( const theme of [ 'light', 'dark' ] ) {
                await callUBO(bgWindow, 'changeUserSettings', 'uiTheme', theme);
                await run(where, theme);
            }
        }
        await place('nav-bar');
        const scale = win.devicePixelRatio * win.screen.availHeight / SMALL_SCREEN_HEIGHT;
        Services.prefs.setCharPref('layout.css.devPixelsPerPx', scale.toFixed(2));
        await sleep(1500);
        for ( const where of places ) {
            await run(where, 'small screen');
        }
        await place('nav-bar');
    } finally {
        Services.prefs.clearUserPref('layout.css.devPixelsPerPx');
        server.stop();
    }

    const checks = {};
    for ( const [ name, c ] of Object.entries(report.cases) ) {
        const failures = [];
        if ( c.error ) {
            failures.push(c.error);
        } else {
            // The page is as wide as asked (fitted: as its view), and laid
            // out at that width.
            const wanted = c.asked === 'fitted' ? c.view : c.asked;
            if ( Math.abs(c.shown - wanted) > 1 || Math.abs(parseInt(c.viewport, 10) - c.shown) > 1 ) {
                failures.push(`asked ${c.asked}, view ${c.view}, shown ${c.shown}, viewport ${c.viewport}`);
            }
            if ( name.startsWith('menu-panel') === false ) {
                // At its widest: the firewall pane beside the main one.
                if ( c.asked < 400 ) { failures.push(`narrow (${c.asked})`); }
                if ( c.framePadding !== '0px 0px 0px 0px' ) { failures.push(`padding ${c.framePadding}`); }
                if ( c.frameBackground !== c.pageBackground ) {
                    failures.push(`frame ${c.frameBackground}, page ${c.pageBackground}`);
                }
                if ( /^url\("data:image\/svg\+xml/.test(c.arrow) === false ) { failures.push(`arrow ${c.arrow}`); }
            }
            if ( c.closed !== true ) { failures.push('the popup stayed'); }
            if ( c.offScreen || c.cutOff > 1 ) {
                failures.push(`panel ${c.panelOnScreen}, screen ${c.screen}, ${c.cutOff} px cut off`);
            }
            if ( c.reach.hostname === false ) { failures.push('the last hostname is out of reach'); }
            if ( c.reach.item === false ) { failures.push('the end of the main pane is out of reach'); }
            if ( c.sizeEvents > 2 ) { failures.push(`${c.sizeEvents} size changes while open`); }
        }
        checks[name] = failures.length === 0 ? 'PASS' : `FAIL: ${failures.join('; ')}`;
    }
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        cases: report.cases,
        ownErrors: ownErrors(consoleLines),
    };
    return report;
};

/******************************************************************************/

// Filtering: what uBO does only on Firefox, on pages served as
// uxp-filtering.test (see the cosmetic scenario for why not 127.0.0.1).
// HTML filtering, also of a gzip-encoded page, and replace=, both through
// webRequest.filterResponseData(); redirect= to a web-accessible resource,
// and a page loading those with and without uBO's secret; header=;
// requestheader=, also of a request which was redirected; csp= and
// permissions=; strict blocking to document-blocked.html; dns.resolve(),
// and CNAME uncloaking of a real public hostname (skipped when its CNAME
// cannot be looked up); the privacy settings uBO controls. A site whose
// HTML filters only stop scripts: its page isn't held back.

const FILTERING_HOST = 'uxp-filtering.test';
const SCRIPTS_HOST = 'uxp-scripts.test';
// When the second half of its page comes
const SCRIPTS_SPLIT_MS = 2000;
// A public hostname whose CNAME chain ends on Akamai's akamaiedge.net.
const CNAME_HOST = 'www.microsoft.com';
const CNAME_DOMAIN = 'akamaiedge.net';

const FILTERING_FILTERS = [
    `${FILTERING_HOST}##^#uxp-html-removed`,
    `${FILTERING_HOST}##^script:has-text(uxpInlineAd)`,
    `||${FILTERING_HOST}^*/replace.js$script,replace=/uxpBefore/uxpAfter/`,
    `||${FILTERING_HOST}^*/redirect.js$script,redirect=noop.js`,
    `||${FILTERING_HOST}^*/header.js$script,header=x-uxp-test:blocked`,
    `||${FILTERING_HOST}^*/data.txt$requestheader=x-uxp-test:blocked`,
    `||${FILTERING_HOST}^*/csp.html$csp=script-src 'none'`,
    `||${FILTERING_HOST}^*/permissions.html$permissions=geolocation=()`,
    `||${FILTERING_HOST}^*/strict.html$document`,
    `||${CNAME_DOMAIN}^$image`,
    `${SCRIPTS_HOST}##^script:has-text(uxpStopInline)`,
    `${SCRIPTS_HOST}##^script:has-text(uxpStopData)`,
    `${SCRIPTS_HOST}##^script[data-uxp-stop]:has-text(uxpStopMarked)`,
    `${SCRIPTS_HOST}##^script:has-text(/uxpStopRe[0-9]+/)`,
];
// replace= takes trusted filters only.
const FILTERING_USER_SETTINGS = [ [ 'userFiltersTrusted', 'true' ] ];

// `text` (ASCII) gzip-compressed, as a binary string, by Gecko's own
// converter; null where there is none.
const gzipOf = function(text) {
    let converter;
    try {
        converter = Cc['@mozilla.org/streamconv;1?from=uncompressed&to=gzip']
            .createInstance(Ci.nsIStreamConverter);
    } catch {
        return null;
    }
    const chunks = [];
    converter.asyncConvertData('uncompressed', 'gzip', {
        onStartRequest() {},
        onDataAvailable(...args) {
            const [ stream, , count ] = args.slice(-3);
            const binary = Cc['@mozilla.org/binaryinputstream;1']
                .createInstance(Ci.nsIBinaryInputStream);
            binary.setInputStream(stream);
            chunks.push(binary.readBytes(count));
        },
        onStopRequest() {},
        QueryInterface: XPCOMUtils.generateQI([ Ci.nsIStreamListener, Ci.nsIRequestObserver ]),
    }, null);
    const input = Cc['@mozilla.org/io/string-input-stream;1']
        .createInstance(Ci.nsIStringInputStream);
    input.setData(text, text.length);
    converter.onStartRequest(null, null);
    converter.onDataAvailable(null, null, input, 0, text.length);
    converter.onStopRequest(null, null, Components.results.NS_OK);
    return chunks.join('');
};

const GZIP_PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>uxp-gzip</title></head>' +
    '<body><div id="uxp-html-removed">removed</div><div id="uxp-html-kept">kept</div></body></html>';

const filteringRoutes = function(path) {
    const html = body => ({ type: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8">${body}</html>` });
    const script = (body, headers) => ({ type: 'application/javascript', body, headers });
    const dataset = 'document.documentElement.dataset';
    switch ( path ) {
    case '/filtering.html':
        return html(`<title>uxp-filtering</title>
<script>window.uxpInlineAd = true;</script>
<script src="/replace.js"></script>
<script src="/redirect.js" onload="${dataset}.redirect = 'loaded'" onerror="${dataset}.redirect = 'error'"></script>
<script src="/header.js" onload="${dataset}.header = 'loaded'" onerror="${dataset}.header = 'error'"></script>
</head><body>
<div id="uxp-html-removed">removed</div><div id="uxp-html-kept">kept</div>
<script>
${dataset}.results = JSON.stringify({
    htmlRemoved: document.getElementById('uxp-html-removed') === null,
    htmlKept: document.getElementById('uxp-html-kept') !== null,
    // Not spelled out here: this script would match the has-text() filter.
    inlineScriptRan: window['uxpInline' + 'Ad'] === true,
    replaced: window.uxpReplaced,
    redirectedScriptRan: window.uxpRedirectedScriptRan === true,
    headerScriptRan: window.uxpHeaderScriptRan === true,
});
</script></body>`);
    // Its scripts don't spell out what the filters look for, but those
    // which they stop. The page's own listener records the scripts it hears
    // of. The second half comes later: a comment to split.
    case '/scripts.html':
        return {
            type: 'text/html; charset=utf-8',
            splitDelayMs: SCRIPTS_SPLIT_MS,
            body: `<!doctype html><html><head><meta charset="utf-8"><title>uxp-scripts</title>
<script>
window.uxpRan = [];
window.uxpHeard = [];
window.addEventListener('beforescriptexecute', ev => { window.uxpHeard.push(ev.target.id); }, true);
</script>
<script id="inline">window.uxpRan.push('inline'); // uxpStopInline</script>
<script id="data" type="application/json">{ "uxpStopData": 1 }</script>
<script id="check">window.uxpDataGone = document.getElementById('data') === null;</script>
<script id="marked" data-uxp-stop>window.uxpRan.push('marked'); // uxpStopMarked</script>
<script id="unmarked">window.uxpRan.push('unmarked'); // uxpStopMarked</script>
<script id="regex">window.uxpRan.push('regex'); // uxpStopRe42</script>
</head><body><div id="uxp-first">first half</div>
<!--${'.'.repeat(3000)}-->
<script id="later">{
    const script = document.createElement('script');
    script.id = 'dynamic';
    script.textContent = "window.uxpRan.push('dynamic'); // uxpStop" + "Inline";
    document.body.appendChild(script);
}</script>
<div id="uxp-last">last</div></body></html>`,
        };
    case '/gzip.html': {
        const gzipped = gzipOf(GZIP_PAGE);
        return gzipped === null
            ? { type: 'text/html; charset=utf-8', body: GZIP_PAGE }
            : { type: 'text/html; charset=utf-8', body: gzipped, headers: [ 'Content-Encoding: gzip' ] };
    }
    case '/cname.html':
        return html(`</head><body><img src="https://${CNAME_HOST}/favicon.ico"
onload="${dataset}.cname = 'loaded'" onerror="${dataset}.cname = 'error'"></body>`);
    case '/csp.html':
        return html(`</head><body><script>${dataset}.scriptRan = 'true';</script></body>`);
    case '/permissions.html':
    case '/strict.html':
        return html('</head><body>uxp</body>');
    case '/replace.js':
        return script("window.uxpReplaced = 'uxpBefore';");
    case '/redirect.js':
        return script('window.uxpRedirectedScriptRan = true;');
    case '/header.js':
        return script('window.uxpHeaderScriptRan = true;', [ 'X-Uxp-Test: blocked' ]);
    case '/data.txt':
        return { type: 'text/plain', body: 'data' };
    case '/redirected.txt':
        return { status: '302 Found', type: 'text/plain', body: '', headers: [ 'Location: /data.txt' ] };
    default:
        return null;
    }
};

// Response headers as webRequest listeners see them once uBO's
// onHeadersReceived has changed them: from an onResponseStarted listener in
// uBO's own page.
const recordResponseHeaders = function(bgWindow, host) {
    const page = Cu.waiveXrays(bgWindow);
    const seen = new Map();
    const listener = Cu.exportFunction(details => {
        const { url, responseHeaders } = Cu.waiveXrays(details);
        const match = /^https?:\/\/([^/:]+)(?::\d+)?(\/[^?#]*)/.exec(url);
        if ( match === null || match[1] !== host ) { return; }
        seen.set(match[2], plain(responseHeaders));
    }, page);
    page.browser.webRequest.onResponseStarted.addListener(
        listener,
        Cu.cloneInto({ urls: [ 'http://*/*' ] }, page),
        Cu.cloneInto([ 'responseHeaders' ], page)
    );
    return {
        get(path, name) {
            const found = (seen.get(path) || []).find(h => h.name.toLowerCase() === name);
            return found ? found.value : null;
        },
        stop() {
            page.browser.webRequest.onResponseStarted.removeListener(listener);
        },
    };
};

const runFiltering = async function() {
    const report = {};
    const checks = {};
    const section = sectionRunner(report);
    let failure = null;
    let headers = null;
    const server = new TestServer(filteringRoutes);
    server.start();
    const base = `http://${FILTERING_HOST}:${server.port}`;
    try {
        const { ext, bgWindow, µb } = await whenUBOReady();
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        headers = recordResponseHeaders(bgWindow, FILTERING_HOST);

        // HTML filtering, replace=, redirect=, header=; web-accessible
        // resources loaded by the page itself
        await section('page', async ( ) => {
            const page = await openTab(`${base}/filtering.html`);
            const data = page.doc.documentElement.dataset;
            report.page = Object.assign(JSON.parse(data.results || '{}'), {
                redirect: data.redirect,
                header: data.header,
            });
            report.webAccessible = {
                webAccessible: await pageLoadsImage(page.doc,
                    `${Cu.waiveXrays(bgWindow).vAPI.net.getWarURL('1x1.gif')}`
                ),
                notWebAccessible: await pageLoadsImage(page.doc, ext.getURL('img/icon_16.png')),
            };
            // The page's own requests, with and without the header.
            const fetched = async (path, value) => {
                const pageWin = Cu.waiveXrays(page.doc.defaultView);
                const options = value !== '' ? { headers: { 'X-Uxp-Test': value } } : {};
                try {
                    const r = await pageWin.fetch(path, Cu.cloneInto(options, pageWin));
                    return await r.text();
                } catch {
                    return 'error';
                }
            };
            report.requestHeader = {
                matching: await fetched('/data.txt', 'blocked'),
                other: await fetched('/data.txt', 'kept'),
                without: await fetched('/data.txt', ''),
                redirected: await fetched('/redirected.txt', 'blocked'),
                redirectedOther: await fetched('/redirected.txt', 'kept'),
            };
            page.close();
        });

        // HTML filters which only stop scripts: the page shows before all of
        // it has come; what they stop is taken out, never heard of by the
        // page, data scripts before the next script runs, and a script which
        // the page adds later is stopped too.
        await section('scripts', async ( ) => {
            const url = `http://${SCRIPTS_HOST}:${server.port}/scripts.html`;
            const started = Date.now();
            const tab = win.gBrowser.addTab(url);
            win.gBrowser.selectedTab = tab;
            const docOf = ( ) => {
                const d = tab.linkedBrowser.contentDocument;
                return d && d.documentURI === url ? d : null;
            };
            await waitFor(( ) => docOf().getElementById('uxp-first'), 30000, 'the first half');
            const firstMs = Date.now() - started;
            const doc = await waitFor(( ) => docOf().readyState === 'complete' && docOf(), 30000, url);
            const page = Cu.waiveXrays(doc.defaultView);
            report.scripts = {
                firstMs,
                completeMs: Date.now() - started,
                ran: Array.from(page.uxpRan || []),
                heard: Array.from(page.uxpHeard || []),
                dataGone: page.uxpDataGone === true,
                inPage: Array.from(doc.scripts, s => s.id),
            };
            win.gBrowser.removeTab(tab);
        });

        await section('gzip', async ( ) => {
            const page = await openTab(`${base}/gzip.html`);
            report.gzip = {
                encoded: gzipOf('uxp') !== null,
                htmlRemoved: page.doc.getElementById('uxp-html-removed') === null,
                htmlKept: page.doc.getElementById('uxp-html-kept') !== null,
            };
            page.close();
        });

        await section('headers', async ( ) => {
            const csp = await openTab(`${base}/csp.html`);
            report.csp = {
                scriptRan: csp.doc.documentElement.dataset.scriptRan === 'true',
                header: headers.get('/csp.html', 'content-security-policy'),
            };
            csp.close();
            const permissions = await openTab(`${base}/permissions.html`);
            report.permissions = { header: headers.get('/permissions.html', 'permissions-policy') };
            permissions.close();
        });

        // Strict blocking: uBO puts its warning page in the tab instead.
        await section('strict', async ( ) => {
            const tab = win.gBrowser.addTab(`${base}/strict.html`);
            win.gBrowser.selectedTab = tab;
            const doc = await waitFor(( ) => {
                const d = tab.linkedBrowser.contentDocument;
                const shown = d && d.readyState === 'complete' && d.getElementById('theURL');
                return shown && shown.textContent.includes('strict.html') ? d : null;
            }, 15000, 'document-blocked.html');
            report.strict = {
                page: doc.documentURI.replace(/\?.*$/, ''),
                isDocumentBlocked: doc.documentURI.startsWith(ext.getURL('document-blocked.html?')),
                extensionPrincipal: doc.nodePrincipal.originNoSuffix === ext.origin,
            };
            win.gBrowser.removeTab(tab);
        });

        await section('dns', async ( ) => {
            report.dns = {
                localhost: await callBackground(bgWindow, 'dns.resolve', 'localhost'),
                unknownHost: await callBackground(bgWindow, 'dns.resolve', 'uxp-no-such-host.invalid'),
                cname: await callBackground(bgWindow, 'dns.resolve', CNAME_HOST, [ 'canonical_name' ]),
            };
        });

        // CNAME uncloaking: the image's hostname is not filtered, its CNAME is.
        await section('cname', async ( ) => {
            const record = report.dns && report.dns.cname && report.dns.cname.value;
            report.cname = { canonicalName: record && record.canonicalName || null };
            if ( (report.cname.canonicalName || '').endsWith(`.${CNAME_DOMAIN}`) === false ) { return; }
            const page = await openTab(`${base}/cname.html`);
            report.cname.image = page.doc.documentElement.dataset.cname || 'not settled';
            report.cname.uboCanonicalName =
                Cu.waiveXrays(bgWindow).vAPI.net.canonicalNameFromHostname(CNAME_HOST) || null;
            // uBO counts its requests a moment after it has filtered them.
            const tabId = ext.tabTracker.getId(page.tab.linkedBrowser);
            report.cname.blockedOnPage = await waitFor(( ) => {
                const pageStore = µb.pageStoreFromTabId(tabId);
                return pageStore ? pageStore.counts.blocked.any : null;
            }, 5000, 'the blocked count').catch(( ) => 0);
            page.close();
        });

        // A stream filter for no request fails, with an event.
        await section('streamFilter', async ( ) => {
            const page = Cu.waiveXrays(bgWindow);
            const filter = Cu.waiveXrays(page.browser.webRequest.filterResponseData('uxp-no-such-request'));
            report.streamFilterError = await new Promise(resolve => {
                const timer = setTimeout(( ) => {
                    resolve({ status: filter.status, error: 'no error event' });
                }, 5000);
                filter.onerror = Cu.exportFunction(( ) => {
                    clearTimeout(timer);
                    resolve({ status: filter.status, error: filter.error });
                }, page);
            });
        });

        await section('privacy', async ( ) => {
            report.privacyPrefs = Object.fromEntries([
                'network.prefetch-next', 'network.dns.disablePrefetch',
                'network.http.speculative-parallel-limit', 'network.predictor.enabled',
                'browser.send_pings',
            ].map(name => [ name, readAnyPref(name) ]));
            const get = name => callBackground(bgWindow, `privacy.${name}.get`, {})
                .then(r => r.error !== undefined ? r : r.value);
            report.privacyAPI = {
                networkPredictionEnabled: await get('network.networkPredictionEnabled'),
                hyperlinkAuditingEnabled: await get('websites.hyperlinkAuditingEnabled'),
            };
            report.privacyStored = Object.keys(JSON.parse(readAnyPref('extensions.ublock-uxp.privacySettings') || '{}'));
            // A setting set, then cleared: its pref comes back to what it was.
            const referrers = 'websites.referrersEnabled';
            const pref = 'network.http.sendRefererHeader';
            report.privacyClear = { before: await get(referrers) };
            report.privacyClear.set = (await callBackground(bgWindow, `privacy.${referrers}.set`, { value: false })).value;
            report.privacyClear.prefWhenSet = readAnyPref(pref);
            report.privacyClear.cleared = (await callBackground(bgWindow, `privacy.${referrers}.clear`, {})).value;
            report.privacyClear.prefUserSetAfter = Services.prefs.prefHasUserValue(pref);
            report.privacyClear.after = await get(referrers);
        });

        // Last, as it restarts the extension: stopping it gives the user's
        // values back (as when it is disabled), starting it applies uBO's
        // again.
        headers.stop();
        headers = null;
        await section('privacyRestore', async ( ) => {
            // One of the prefs uBO sets, whose default in this browser is
            // not what uBO sets.
            const [ pref, uboValue ] = [
                [ 'network.prefetch-next', false ],
                [ 'network.dns.disablePrefetch', true ],
                [ 'network.predictor.enabled', false ],
                [ 'network.http.speculative-parallel-limit', 0 ],
            ].find(([ name, value ]) => {
                const defaultValue = readDefaultPref(name);
                return defaultValue !== null && defaultValue !== value;
            }) || [];
            if ( pref === undefined ) {
                report.privacyRestore = { skipped: 'every pref already defaults to what uBO sets' };
                return;
            }
            const changes = [];
            const observer = {
                observe: ( ) => { changes.push(readAnyPref(pref)); },
            };
            Services.prefs.addObserver(pref, observer, false);
            try {
                const before = extension;
                Cu.waiveXrays(bgWindow).browser.runtime.reload();
                await waitFor(( ) => extension !== null && extension !== before, 30000, 'the extension to restart');
                await whenUBOReady();
            } finally {
                Services.prefs.removeObserver(pref, observer);
            }
            report.privacyRestore = {
                pref,
                defaultValue: readDefaultPref(pref),
                uboValue,
                changes,
                final: readAnyPref(pref),
            };
        });
    } catch (ex) {
        failure = String(ex);
    }
    if ( headers !== null ) { headers.stop(); }
    server.stop();

    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const served = path => server.requests.some(r => r.endsWith(path));
    const page = report.page || {};
    checks.htmlFiltering = pass(page.htmlRemoved === true && page.htmlKept === true && page.inlineScriptRan === false, page);
    const gzip = report.gzip || {};
    checks.htmlFilteringGzip = gzip.encoded === false
        ? 'SKIP: no gzip converter'
        : pass(gzip.htmlRemoved === true && gzip.htmlKept === true, gzip);
    const scripts = report.scripts || {};
    checks.scriptFilters = pass(
        scripts.firstMs < SCRIPTS_SPLIT_MS && scripts.completeMs >= SCRIPTS_SPLIT_MS &&
        JSON.stringify(scripts.ran) === '["unmarked"]' && scripts.dataGone === true &&
        JSON.stringify(scripts.heard) === '["check","unmarked","later"]' &&
        JSON.stringify(scripts.inPage) === '["","check","unmarked","later"]',
        scripts);
    checks.replace = pass(page.replaced === 'uxpAfter', page.replaced);
    checks.redirect = pass(page.redirect === 'loaded' && page.redirectedScriptRan === false && served('/redirect.js') === false,
        [ page.redirect, page.redirectedScriptRan, served('/redirect.js') ]);
    const war = report.webAccessible || {};
    checks.webAccessible = pass(war.webAccessible === 'loaded' && war.notWebAccessible === 'error', war);
    checks.header = pass(page.header === 'error' && page.headerScriptRan === false, [ page.header, page.headerScriptRan ]);
    const requestHeader = report.requestHeader || {};
    checks.requestHeader = pass(requestHeader.matching === 'error' && requestHeader.redirected === 'error' &&
        [ 'other', 'without', 'redirectedOther' ].every(k => requestHeader[k] === 'data'), requestHeader);
    const csp = report.csp || {};
    checks.csp = pass(csp.scriptRan === false && /script-src 'none'/.test(csp.header || ''), csp);
    const permissions = report.permissions || {};
    checks.permissions = pass(/geolocation=\(\)/.test(permissions.header || ''), permissions);
    const strict = report.strict || {};
    checks.strictBlocking = pass(strict.isDocumentBlocked === true && strict.extensionPrincipal === true && served('/strict.html') === false,
        [ strict, served('/strict.html') ]);
    const dns = report.dns || {};
    checks.dns = pass(
        dns.localhost && dns.localhost.value && dns.localhost.value.addresses.length !== 0 &&
        dns.unknownHost && dns.unknownHost.error === 'NS_ERROR_UNKNOWN_HOST',
        [ dns.localhost, dns.unknownHost ]);
    const cname = report.cname || {};
    checks.cnameUncloaking = cname.image === undefined
        ? `SKIP: no ${CNAME_DOMAIN} CNAME for ${CNAME_HOST} here (${JSON.stringify(dns.cname)})`
        : pass(cname.image === 'error' && (cname.uboCanonicalName || '').endsWith(CNAME_DOMAIN) && cname.blockedOnPage >= 1, cname);
    const streamError = report.streamFilterError || {};
    checks.streamFilterError = pass(streamError.status === 'failed' && streamError.error === 'Invalid request ID', streamError);
    const prefs = report.privacyPrefs || {};
    const api = report.privacyAPI || {};
    const controlledOff = s => s !== undefined && s.value === false && s.levelOfControl === 'controlled_by_this_extension';
    checks.privacySettings = pass(
        prefs['network.prefetch-next'] === false && prefs['network.dns.disablePrefetch'] === true &&
        prefs['network.http.speculative-parallel-limit'] === 0 && prefs['network.predictor.enabled'] !== true &&
        prefs['browser.send_pings'] === false &&
        controlledOff(api.networkPredictionEnabled) && controlledOff(api.hyperlinkAuditingEnabled),
        [ prefs, api ]);
    const clear = report.privacyClear || {};
    checks.privacyClear = pass(
        clear.set === true && clear.prefWhenSet === 0 && clear.cleared === true &&
        clear.prefUserSetAfter === false && clear.after !== undefined && clear.after.value === true &&
        clear.after.levelOfControl === 'controllable_by_this_extension',
        clear);
    // The pref goes back to the browser's default, then to uBO's value.
    const restore = report.privacyRestore || {};
    checks.privacyRestore = restore.skipped !== undefined
        ? `SKIP: ${restore.skipped}`
        : pass(
            Array.isArray(restore.changes) && restore.changes.includes(restore.defaultValue) &&
            restore.final === restore.uboValue,
            restore);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        page: report.page,
        webAccessible: report.webAccessible,
        csp: report.csp,
        permissions: report.permissions,
        strict: report.strict,
        cname: report.cname,
        privacyStored: report.privacyStored,
        privacyRestore: report.privacyRestore,
        sectionErrors: report.errors,
        serverRequests: server.requests,
        ownErrors: ownErrors(consoleLines),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Guards: what must never get past uBO, nor be mixed up.
//
// - A site opens none of uBO's files, by a redirect either.
// - Requests made while uBO starts wait for its verdict.
// - removeparam= on a request to another site: the same address but for the
//   parameter, which the browser's own check of such requests must accept.
// - Requests from frames without an address of their own are their page's.
// - What uBO leaves in a page doesn't tell two sites that they have the same
//   visitor.
// - Filters for international site names, `:shadow()`, and those added while
//   the filter lists load.
// - Popups, however the page opened them, but not what the user opens; a tab
//   moved to another window.

const GUARDS_HOST = 'uxp-guards.test';
const GUARDS_OTHER_HOST = 'uxp-guards-other.test';
const GUARDS_API_HOST = 'uxp-guards-api.test';
const GUARDS_AD_HOST = 'uxp-guards-ad.test';
const GUARDS_SCRIPT_HOST = 'uxp-guards-script.test';
const GUARDS_POPUP_HOST = 'uxp-guards-popup.test';
const GUARDS_LATE_HOST = 'uxp-guards-late.test';
const GUARDS_IDN_HOST = 'xn--uxp-bcher-u9a.test';
const GUARDS_IDN_NAME = 'uxp-b\u00FCcher.test';

const GUARDS_FILTERS = [
    `||${GUARDS_AD_HOST}^`,
    `||${GUARDS_API_HOST}^$xhr,removeparam=utm_uxp`,
    `||${GUARDS_SCRIPT_HOST}^$script,domain=${GUARDS_HOST}`,
    `||${GUARDS_POPUP_HOST}^$popup`,
    `${GUARDS_HOST},${GUARDS_OTHER_HOST}##+js(aopr, uxpGuardsRead)`,
    `${GUARDS_HOST}###uxp-host-has:has(:shadow(.uxp-inner))`,
    `${GUARDS_HOST}###uxp-host-remove:shadow(.uxp-inner):remove()`,
    `${GUARDS_IDN_NAME}##.uxp-idn`,
    `||${GUARDS_IDN_NAME}^$xhr`,
];

const guardsRoutes = function(path) {
    const toOwnFile = {
        '/to-dashboard': 'dashboard.html',
        '/to-image': 'web_accessible_resources/1x1.gif',
        '/to-data': 'data:text/html,<title>uxp</title>.html',
    }[path];
    if ( toOwnFile !== undefined ) {
        const location = `Location: ${extension.getURL(toOwnFile)}`;
        return { status: '302 Found', type: 'text/plain', body: '', headers: [ location ] };
    }
    if ( path.endsWith('.html') ) {
        return {
            type: 'text/html; charset=utf-8',
            body: `<!doctype html><title>uxp-guards</title><body>
<div class="uxp-idn">idn</div><div id="uxp-host-has"></div><div id="uxp-host-remove"></div>
<script>for ( const host of document.querySelectorAll('[id^="uxp-host-"]') ) {
    host.attachShadow({ mode: 'open' }).innerHTML = '<b class="uxp-inner">inner</b>';
}</script></body>`,
        };
    }
    const headers = [ 'Access-Control-Allow-Origin: *' ];
    if ( path.endsWith('.js') ) {
        return { type: 'application/javascript', body: 'top.uxpScriptRan = true;', headers };
    }
    return { type: 'text/plain', body: 'served', headers };
};

const runGuards = async function() {
    const checks = {};
    const check = async (name, fn) => {
        try {
            const { ok, ...seen } = await fn();
            checks[name] = ok ? 'PASS' : `FAIL: ${JSON.stringify(seen)}`;
        } catch (ex) {
            checks[name] = `FAIL: ${ex}`;
        }
    };
    const server = new TestServer(guardsRoutes);
    server.start();
    const urlOf = (host, path) => `http://${host}:${server.port}${path}`;
    const { ext, bgWindow, µb, frameManager } = await whenUBOReady();
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    const isOwn = url => url.startsWith(ext.origin);
    const pageOf = doc => Cu.waiveXrays(doc.defaultView);
    // By the page itself: the answer's text, or 'blocked'.
    const fetched = async (doc, url) => {
        try {
            const response = await pageOf(doc).fetch(url);
            return await response.text();
        } catch {
        }
        return 'blocked';
    };
    const displayOf = (doc, node) => doc.defaultView.getComputedStyle(node).display;
    const page = await openTab(urlOf(GUARDS_HOST, '/page.html'));
    const other = await openTab(urlOf(GUARDS_OTHER_HOST, '/page.html'));

    await check('ownFilesByRedirect', async ( ) => {
        const { doc } = page;
        const frames = [];
        for ( const path of [ '/to-dashboard', '/to-data' ] ) {
            const frame = doc.createElement('iframe');
            frame.src = path;
            doc.body.appendChild(frame);
            frames.push(frame);
        }
        const tab = win.gBrowser.addTab(urlOf(GUARDS_HOST, '/to-dashboard'));
        const image = await pageLoadsImage(doc, urlOf(GUARDS_HOST, '/to-image'));
        await waitFor(( ) => server.requests.filter(r => r.includes('/to-')).length >= 4, 10000, 'the redirects');
        await sleep(2000);
        const seen = {
            image,
            frames: frames.map(f => `${f.contentDocument.nodePrincipal.originNoSuffix} ${f.contentDocument.documentURI}`),
            tab: `${tab.linkedBrowser.contentPrincipal.originNoSuffix} ${tab.linkedBrowser.currentURI.spec}`,
        };
        win.gBrowser.removeTab(tab);
        for ( const frame of frames ) { frame.remove(); }
        return { ok: image === 'error' && [ ...seen.frames, seen.tab ].every(s => isOwn(s) === false), ...seen };
    });

    await check('removeparamOnOtherSite', async ( ) => {
        const text = await fetched(page.doc, urlOf(GUARDS_API_HOST, '/api?utm_uxp=1&kept=2'));
        const requests = server.requests.filter(r => r.startsWith(GUARDS_API_HOST));
        return { ok: text === 'served' && requests.join() === `${GUARDS_API_HOST}/api?kept=2`, text, requests };
    });

    await check('framesWithoutAddress', async ( ) => {
        const { doc } = page;
        const results = {};
        for ( const [ name, srcdoc ] of [ [ 'blank', '' ], [ 'srcdoc', '<body>s</body>' ] ] ) {
            const frame = doc.createElement('iframe');
            if ( srcdoc !== '' ) { frame.srcdoc = srcdoc; }
            doc.body.appendChild(frame);
            await sleep(500);
            const inner = frame.contentDocument;
            const script = inner.createElement('script');
            script.src = urlOf(GUARDS_SCRIPT_HOST, `/${name}.js`);
            results[name] = await new Promise(resolve => {
                script.addEventListener('load', ( ) => { resolve('loaded'); });
                script.addEventListener('error', ( ) => { resolve('error'); });
                inner.body.appendChild(script);
            });
            frame.remove();
        }
        return { ok: results.blank === 'error' && results.srcdoc === 'error', ...results };
    });

    // Where the scripts are, a page reads from an error one of them throws.
    await check('nothingSharedBySites', async ( ) => {
        const marks = [], stacks = [];
        for ( const { doc } of [ page, other ] ) {
            const url = urlOf(GUARDS_AD_HOST, `/ad.gif?${marks.length}`);
            const image = doc.createElement('img');
            image.src = url;
            doc.body.appendChild(image);
            await waitFor(( ) => displayOf(doc, image) === 'none', 5000, 'the blocked image to be hidden');
            marks.push(Array.from(image.attributes, a => a.name).filter(name => name !== 'src'));
            stacks.push(pageOf(doc).eval(
                `(( ) => { try { void window.uxpGuardsRead; } catch (ex) { return ex.stack; } return ''; })()`
            ));
        }
        const addresses = stacks.map(stack => (/chrome:[^\s:]+/.exec(stack) || [ '' ])[0]);
        const own = marks[0].filter(name => marks[1].includes(name) === false);
        return {
            ok: marks[0].length === marks[1].length && own.length === marks[0].length &&
                stacks.every(stack => stack !== '') &&
                addresses.every(address => /^(?:chrome:\/\/page-scripts\/content\/\d+\.js)?$/.test(address)),
            marks, addresses, stacks,
        };
    });

    // Neither address of the scripts which run in the page (PageScripts in
    // api-content.js) answers a page: as for a name nobody has.
    await check('pageScriptsOutOfReach', async ( ) => {
        const { doc } = page;
        const { contentScripts } = extension;
        const numbers = Array.from(contentScripts.pageScripts.entries.keys());
        const file = `${numbers[0]}.js`;
        const asScript = url => new Promise(resolve => {
            const script = doc.createElement('script');
            script.src = url;
            script.addEventListener('load', ( ) => { resolve('loaded'); });
            script.addEventListener('error', ( ) => { resolve('error'); });
            doc.body.appendChild(script);
            sleep(3000).then(( ) => { resolve('no answer'); });
        });
        const seen = {};
        for ( const url of [
            `chrome://page-scripts/content/${file}`,
            `moz-extension://page-scripts/${file}`,
            `moz-extension://nobody-has-this/${file}`,
        ] ) {
            seen[url] = `${await asScript(url)}, ${await fetched(doc, url)}`;
        }
        const own = `moz-extension://page-scripts/${file}`;
        const none = `moz-extension://nobody-has-this/${file}`;
        const chromeURL = `chrome://page-scripts/content/${file}`;
        return {
            ok: numbers.length !== 0 && seen[own] === seen[none] &&
                /loaded|served/.test(`${seen[own]} ${seen[chromeURL]}`) === false,
            scripts: numbers.length, seen,
        };
    });

    await check('shadow', async ( ) => {
        const { doc } = page;
        const has = doc.getElementById('uxp-host-has');
        const remove = pageOf(doc).document.getElementById('uxp-host-remove');
        const seen = { has: displayOf(doc, has), left: remove.shadowRoot.childElementCount };
        return { ok: seen.has === 'none' && seen.left === 0, ...seen };
    });

    await check('internationalNames', async ( ) => {
        // Its own address has the name as the user sees it.
        const idn = await openTab(urlOf(GUARDS_IDN_NAME, '/page.html'));
        await sleep(500);
        const seen = {
            hidden: displayOf(idn.doc, idn.doc.querySelector('.uxp-idn')),
            hiddenElsewhere: displayOf(other.doc, other.doc.querySelector('.uxp-idn')),
            request: await fetched(page.doc, urlOf(GUARDS_IDN_HOST, '/api')),
        };
        idn.close();
        return { ok: seen.hidden === 'none' && seen.hiddenElsewhere === 'block' && seen.request === 'blocked', ...seen };
    });

    await check('popups', async ( ) => {
        const popup = pageOf(page.doc);
        const link = url => {
            const a = popup.document.createElement('a');
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener';
            popup.document.body.appendChild(a);
            a.click();
        };
        const ways = {
            plain: url => { popup.open(url); },
            noopener: url => { popup.open(url, '_blank', 'noopener'); },
            openerCleared: url => { popup.eval(`window.open(${JSON.stringify(url)}).opener = null;`); },
            link,
            ownWindow: url => { popup.open(url, '', 'width=500,height=400'); },
        };
        const left = path => openTabs().filter(tab => tab.linkedBrowser.currentURI.spec.endsWith(path));
        const seen = {};
        for ( const [ name, open ] of Object.entries(ways) ) {
            for ( const host of [ GUARDS_POPUP_HOST, GUARDS_OTHER_HOST ] ) {
                win.gBrowser.selectedTab = page.tab;
                const path = `/popup-${name}.html`;
                open(urlOf(host, path));
                await sleep(2500);
                const tabs = left(path);
                const result = tabs.length === 0 ? 'closed' : 'open';
                seen[name] = `${seen[name] || ''}${result} `;
                for ( const tab of tabs ) {
                    tab.ownerDocument.defaultView.gBrowser.removeTab(tab);
                }
                await sleep(300);
            }
        }
        return { ok: Object.values(seen).every(s => s === 'closed open '), ...seen };
    });

    // The user's own clicks on a link to a site whose popups are blocked.
    await check('linksOpenedByUser', async ( ) => {
        const { doc } = page;
        const seen = {};
        for ( const [ name, button ] of [ [ 'left', 0 ], [ 'middle', 1 ] ] ) {
            win.gBrowser.selectedTab = page.tab;
            const path = `/user-${name}.html`;
            const link = doc.createElement('a');
            link.href = urlOf(GUARDS_POPUP_HOST, path);
            link.target = '_blank';
            link.rel = 'noopener';
            link.textContent = 'link';
            link.style.cssText = 'position:fixed;top:0;left:0;width:80px;height:40px';
            doc.body.appendChild(link);
            await sleep(500);
            const utils = doc.defaultView.QueryInterface(Ci.nsIInterfaceRequestor)
                .getInterface(Ci.nsIDOMWindowUtils);
            for ( const type of [ 'mousedown', 'mouseup' ] ) {
                utils.sendMouseEvent(type, 20, 20, button, 1, 0);
                await sleep(80);
            }
            await sleep(2500);
            link.remove();
            const tabs = openTabs().filter(tab => tab.linkedBrowser.currentURI.spec.endsWith(path));
            seen[name] = tabs.length;
            for ( const tab of tabs ) {
                tab.ownerDocument.defaultView.gBrowser.removeTab(tab);
            }
        }
        return { ok: seen.left === 1 && seen.middle === 1, ...seen };
    });

    await check('movedTab', async ( ) => {
        const background = Cu.waiveXrays(bgWindow);
        const committed = [];
        const listener = Cu.exportFunction(details => {
            committed.push(Cu.waiveXrays(details).url);
        }, background);
        const { onCommitted } = background.browser.webNavigation;
        onCommitted.addListener(listener);
        const newWindow = win.gBrowser.replaceTabWithWindow(other.tab);
        await sleep(3000);
        const { selectedBrowser } = newWindow.gBrowser;
        const url = urlOf(GUARDS_OTHER_HOST, '/moved.html');
        selectedBrowser.loadURI(url);
        await sleep(2500);
        onCommitted.removeListener(listener);
        const uboURL = frameManager.getTopURL(ext.tabTracker.getId(selectedBrowser));
        const seen = { commits: committed.filter(u => u === url).length, uboURL };
        newWindow.close();
        return { ok: seen.commits === 1 && seen.uboURL === url, ...seen };
    });

    await check('filtersWhileListsLoad', async ( ) => {
        const url = urlOf(GUARDS_LATE_HOST, '/api');
        const before = await fetched(page.doc, url);
        const first = µb.loadFilterLists();
        await sleep(500);
        const { content } = await µb.loadUserFilters();
        await µb.saveUserFilters(`${content}\n||${GUARDS_LATE_HOST}^`);
        await µb.loadFilterLists();
        const after = await fetched(page.doc, url);
        await first;
        return { ok: before === 'served' && after === 'blocked', before, after };
    });

    // Last: uBO starts again.
    await check('heldWhileStarting', async ( ) => {
        ext.restartBackground();
        const requests = [];
        for ( let i = 0; i < 20; i++ ) {
            requests.push(fetched(page.doc, urlOf(GUARDS_AD_HOST, `/held${i}`)));
            await sleep(50);
        }
        const results = await Promise.all(requests);
        const served = server.requests.filter(r => r.includes('/held'));
        return { ok: results.every(r => r === 'blocked') && served.length === 0, results, served };
    });

    page.close();
    server.stop();
    return {
        summary: {
            app: `${Services.appinfo.name} ${Services.appinfo.version}`,
            checks,
            ownErrors: ownErrors(consoleLines),
        },
    };
};

/******************************************************************************/

// Uninstall: what uBO leaves behind once removed -- as with Firefox's
// WebExtensions, nothing but the admin's managed storage. The add-on
// removes itself; this code runs on from its unloaded scope, without the
// console mirror (bootstrap.js stops the harness).

const UBO_PRIVACY_PREFS = [
    'network.prefetch-next', 'network.dns.disablePrefetch',
    'network.http.speculative-parallel-limit', 'network.predictor.enabled',
    'browser.send_pings',
];

// Whether the browser's own (chrome) origin has an IndexedDB database of
// that name. Opening a missing one creates it: it is deleted again.
// (Aborting its creation instead makes Gecko report an internal error.)
const databaseExists = name => new Promise(resolve => {
    let created = false;
    const request = indexedDB.open(name);
    request.onupgradeneeded = event => {
        created = event.oldVersion === 0;
    };
    request.onsuccess = ( ) => {
        request.result.close();
        if ( created === false ) {
            resolve(true);
            return;
        }
        const deletion = indexedDB.deleteDatabase(name);
        deletion.onsuccess = deletion.onerror = ( ) => { resolve(false); };
    };
    request.onerror = event => {
        event.preventDefault();
        resolve(false);
    };
});

// What the add-on keeps in the profile.
const leftovers = async function(addonId, uuid) {
    const originStorage = [];
    const dir = Services.dirsvc.get('ProfD', Ci.nsIFile);
    dir.append('storage');
    dir.append('default');
    if ( dir.exists() ) {
        const entries = dir.directoryEntries;
        while ( entries.hasMoreElements() ) {
            const entry = entries.getNext().QueryInterface(Ci.nsIFile);
            if ( entry.leafName.startsWith(`moz-extension+++${uuid}`) ) {
                originStorage.push(entry.leafName);
            }
        }
    }
    let buttonPlacement = null;
    try {
        const { CustomizableUI } = Cu.import('resource:///modules/CustomizableUI.jsm', {});
        buttonPlacement = CustomizableUI.getPlacementOfWidget('ublock-uxp-button', false, true);
    } catch {
        const doc = 'chrome://browser/content/browser.xul';
        const store = Cc['@mozilla.org/xul/xulstore;1'].getService(Ci.nsIXULStore);
        const ids = store.getIDsEnumerator(doc);
        while ( ids.hasMore() ) {
            const id = ids.getNext();
            const attributes = store.getAttributeEnumerator(doc, id);
            while ( attributes.hasMore() ) {
                const name = attributes.getNext();
                const value = store.getValue(doc, id, name);
                if ( value.includes('ublock-uxp-button') === false ) { continue; }
                buttonPlacement = Object.assign(buttonPlacement || {}, { [`${id} ${name}`]: value });
            }
        }
    }
    return {
        prefs: Services.prefs.getChildList('extensions.ublock-uxp.', {})
            .filter(name => Services.prefs.prefHasUserValue(name))
            .sort(),
        originStorage,
        storageLocal: await databaseExists(`uxp-webext-storage:${addonId}`),
        buttonPlacement,
        privacyPrefsSet: UBO_PRIVACY_PREFS.filter(name => Services.prefs.prefHasUserValue(name)),
    };
};

// disableFirst: removed while disabled, when the runtime is not loaded.
const runUninstall = async function(disableFirst) {
    const report = {};
    const checks = {};
    let failure = null;
    try {
        const { ext } = await whenUBOReady();
        const { id, uuid } = ext;
        await sleep(2000);
        // Pale Moon: on a toolbar which the user made too.
        const { documentURI } = Services.wm.getMostRecentWindow('navigator:browser').document;
        const isPaleMoon = Services.appinfo.name === 'Pale Moon';
        const store = Cc['@mozilla.org/xul/xulstore;1'].getService(Ci.nsIXULStore);
        if ( isPaleMoon ) {
            store.setValue(documentURI, 'customToolbars', 'toolbar1',
                'Uxp Test|collapsed-false|print-button,ublock-uxp-button,history-button');
        }
        report.before = await leftovers(id, uuid);
        const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
        const addon = await new Promise(resolve => { AddonManager.getAddonByID(id, resolve); });
        const uninstallStarted = Date.now();
        if ( disableFirst ) {
            addon.userDisabled = true;
            await sleep(1000);
            report.afterDisable = await leftovers(id, uuid);
        }
        addon.uninstall();
        // QuotaManager clears the origin's storage asynchronously.
        const deadline = Date.now() + 10000;
        do {
            await sleep(500);
            report.after = await leftovers(id, uuid);
        } while ( report.after.originStorage.length !== 0 && Date.now() < deadline );
        report.addonGone = await new Promise(resolve => {
            AddonManager.getAddonByID(id, found => { resolve(found === null); });
        });
        if ( isPaleMoon ) {
            report.customToolbar = store.getValue(documentURI, 'customToolbars', 'toolbar1');
            checks.customToolbar =
                report.customToolbar === 'Uxp Test|collapsed-false|print-button,history-button'
                    ? 'PASS'
                    : `FAIL: ${JSON.stringify(report.customToolbar)}`;
        }
        report.errorsDuringUninstall = (Services.console.getMessageArray() || [])
            .filter(m => m instanceof Ci.nsIScriptError && m.timeStamp >= uninstallStarted &&
                (m.flags & Ci.nsIScriptError.warningFlag) === 0)
            .map(m => `+${m.timeStamp - uninstallStarted} ms [${m.category}, window ${m.innerWindowID}] ` +
                `${m.errorMessage} @ ${m.sourceName}:${m.lineNumber}`);
    } catch (ex) {
        failure = String(ex);
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { before = {}, after = {} } = report;
    checks.somethingToRemove = pass(
        (before.prefs || []).includes('extensions.ublock-uxp.uuid') &&
        (before.originStorage || []).length !== 0 &&
        before.storageLocal === true && before.buttonPlacement !== null,
        before);
    // As in Firefox: disabled, the data stays; the privacy prefs are the
    // user's again.
    if ( disableFirst ) {
        const disabled = report.afterDisable || {};
        checks.disableKeepsData = pass(
            (disabled.prefs || []).includes('extensions.ublock-uxp.uuid') &&
            (disabled.originStorage || []).length !== 0 && disabled.storageLocal === true &&
            Array.isArray(disabled.privacyPrefsSet) && disabled.privacyPrefsSet.length === 0,
            disabled);
    }
    checks.addonRemoved = pass(report.addonGone === true, report.addonGone);
    checks.prefs = pass(
        JSON.stringify(after.prefs) === JSON.stringify([ 'extensions.ublock-uxp.managedStorage' ]),
        after.prefs);
    checks.originStorage = pass(Array.isArray(after.originStorage) && after.originStorage.length === 0, after.originStorage);
    checks.storageLocal = pass(after.storageLocal === false, after.storageLocal);
    checks.buttonPlacement = pass(after.buttonPlacement === null, after.buttonPlacement);
    checks.privacyPrefs = pass(Array.isArray(after.privacyPrefsSet) && after.privacyPrefsSet.length === 0, after.privacyPrefsSet);
    checks.noErrors = pass(Array.isArray(report.errorsDuringUninstall) && report.errorsDuringUninstall.length === 0,
        report.errorsDuringUninstall);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        before,
        afterDisable: report.afterDisable,
        after,
        errorsDuringUninstall: report.errorsDuringUninstall,
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// The release's update manifest (tools/make-uxp.mjs writes it), read by this
// browser's own update checker as if from GitHub: what it offers here.
const runUpdate = async function() {
    const report = {};
    const checks = {};
    let failure = null;
    const expected = JSON.parse(getPref('updateExpected', '{}'));
    let manifest = '';
    const server = new TestServer(path =>
        path === '/update.rdf' ? { type: 'text/xml', body: manifest } : null
    );
    try {
        const { ext } = await whenUBOReady();
        manifest = readBytes(getPref('updateManifest', ''));
        server.start();
        const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
        const { AddonUpdateChecker } = Cu.import('resource://gre/modules/addons/AddonUpdateChecker.jsm', {});
        const updates = await new Promise((resolve, reject) => {
            AddonUpdateChecker.checkForUpdates(ext.id, null, `http://127.0.0.1:${server.port}/update.rdf`, {
                onUpdateCheckComplete: resolve,
                onUpdateCheckError: status => { reject(new Error(`update check error ${status}`)); },
            });
        });
        const describe = update => ({
            version: update.version,
            updateURL: update.updateURL || null,
            updateHash: update.updateHash || null,
            apps: Array.from(update.targetApplications, app => `${app.id} ${app.minVersion} - ${app.maxVersion}`),
        });
        report.updates = Array.from(updates, describe);
        const offered = AddonUpdateChecker.getNewestCompatibleUpdate(updates);
        report.offered = offered ? describe(offered) : null;
        const addon = await new Promise(resolve => { AddonManager.getAddonByID(ext.id, resolve); });
        report.installed = { version: addon.version, updateURL: addon.updateURL || null };
    } catch (ex) {
        failure = String(ex);
    } finally {
        server.stop();
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { updates = [], offered = null, installed = {} } = report;
    checks.parsed = pass(updates.length !== 0 && updates.every(u => u.version === expected.version), updates);
    checks.offered = pass(offered !== null && offered.version === expected.version, offered);
    // The release's own asset, under the tag of its version.
    const link = offered !== null ? offered.updateURL : null;
    checks.downloadLink = pass(link !== null && link.startsWith('https://github.com/') &&
        link.endsWith(`/releases/download/${expected.version}/${expected.file}`), link);
    const hash = offered !== null ? offered.updateHash : null;
    checks.hash = pass(hash === expected.hash, hash);
    checks.debugBuildNeverUpdates = pass(installed.updateURL === null, installed);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        offered,
        installed,
        updates,
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Stop while busy: uBO disabled while a page loads, once while it boots
// (the runtime holds the page's requests for uBO's answer), once while it
// filters (its HTML filter reading the page's document, half arrived), a
// window of another kind (a dialog) open from before that stop to after it.
// The pages must still finish, whole, the runtime must log nothing once
// stopped (nor keep watching the dialog), and uBO must block again once
// re-enabled. The add-on that comes
// back runs no scenario: this harness drives on to the end.

const STOP_HOST = 'uxp-stop.test';
const STOP_FILTERS = [
    `||${STOP_HOST}^*/uxp-blocked/`,
    `${STOP_HOST}##^#uxp-stop-removed`,
];
// Added by the stalls scenario while uBO reloads.
const ADDED_FILTER = `||${STOP_HOST}^*/uxp-added/`;
const RUNTIME_SOURCE = /^chrome:\/\/ublock-uxp\/content\/uxp\/|\/ublock@sinfulosd\.xpi!\/bootstrap\.js$/;
const UBO_SOURCE = /^moz-extension:\/\//;

const stopRoutes = function(path) {
    const svg = color => ({
        type: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${color}"/></svg>`,
    });
    switch ( path ) {
    // Its two halves arrive 3 s apart; its slow image and XHR, 3 s late.
    case '/busy.html':
        return {
            type: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta charset="utf-8"><title>busy</title></head><body>
<img id="okImage" src="/ok/image.svg"><img id="adImage" src="/uxp-blocked/ad.svg"><img id="slowImage" src="/slow/image.svg">
<div id="uxp-stop-removed">removed by an HTML filter</div>
<script>${recorderScript(`
const xhr = new XMLHttpRequest();
xhr.open('GET', '/slow/xhr.txt');
xhr.onload = ( ) => { results.slowXHR = xhr.status; save(); };
xhr.onerror = ( ) => { results.slowXHR = 'error'; save(); };
xhr.send();`)}</script>
<p id="filler">${'uxp '.repeat(8192)}</p><p id="tail">end</p></body></html>`,
            splitDelayMs: 3000,
        };
    case '/probe.html':
        return {
            type: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta charset="utf-8"></head><body>
<img id="okImage" src="/ok/probe.svg"><img id="adImage" src="/uxp-blocked/probe.svg">
<script>${recorderScript('')}</script></body></html>`,
        };
    // Its image is blocked by a filter added while uBO reloads (stalls).
    case '/added.html':
        return {
            type: 'text/html; charset=utf-8',
            body: `<!doctype html><html><head><meta charset="utf-8"></head><body>
<img id="okImage" src="/ok/probe.svg"><img id="adImage" src="/uxp-added/probe.svg">
<script>${recorderScript('')}</script></body></html>`,
        };
    case '/ok/image.svg':
    case '/ok/probe.svg':
        return svg('green');
    case '/uxp-blocked/ad.svg':
    case '/uxp-blocked/probe.svg':
    case '/uxp-added/probe.svg':
        return svg('red');
    case '/slow/image.svg':
        return { ...svg('blue'), delayMs: 3000 };
    case '/slow/xhr.txt':
        return { type: 'text/plain', body: 'slow', delayMs: 3000 };
    default:
        return null;
    }
};

// Errors logged since `since` by the runtime, and by uBO's own pages. Read
// from the harness's record, not from the console service: that one drops
// a window's messages once the window is destroyed, so the error of a page
// that went away (a pane uBO blanked, a tab closed) would be missed.
const errorsSince = function(since) {
    const out = { runtime: [], ubo: [] };
    for ( const line of consoleLines ) {
        if ( line.time < since ) { continue; }
        if ( line.kind !== 'error' && line.kind !== 'console.error' ) { continue; }
        const file = line.source.replace(/(?::\d+)+$/, '');
        const text = `+${line.time - since} ms ${line.text} @ ${line.source}`;
        if ( RUNTIME_SOURCE.test(file) ) {
            out.runtime.push(text);
        } else if ( UBO_SOURCE.test(file) ) {
            out.ubo.push(text);
        }
    }
    return out;
};

// A tab's test document once loaded, all its resources settled.
const finishedPage = async function(tab, timeout) {
    const doc = await waitFor(( ) => {
        const d = tab.linkedBrowser.contentDocument;
        return d && d.documentURI.startsWith('http') && d.readyState === 'complete' ? d : null;
    }, timeout, 'the page to finish loading').catch(( ) => null);
    if ( doc === null ) { return { finished: false }; }
    const results = ( ) => doc.body && doc.body.dataset.results ? JSON.parse(doc.body.dataset.results) : {};
    if ( doc.getElementById('slowImage') !== null ) {
        await waitFor(( ) => results().slowXHR !== undefined, 5000, 'the slow XHR').catch(( ) => null);
    }
    return {
        finished: true,
        whole: doc.getElementById('okImage') !== null &&
            (doc.getElementById('filler') === null || doc.getElementById('tail') !== null),
        htmlFiltered: doc.getElementById('slowImage') !== null && doc.getElementById('uxp-stop-removed') === null,
        results: results(),
    };
};

// Whether the add-on that came back blocks: probe pages until one loads
// without its blocked image ever reaching the server.
const probeBlocking = async function(win, server, timeout) {
    const started = Date.now();
    const adRequests = ( ) => server.requests.filter(r => r.endsWith('/uxp-blocked/probe.svg')).length;
    for ( let attempt = 1; Date.now() - started < timeout; attempt++ ) {
        const before = adRequests();
        const tab = win.gBrowser.addTab(`http://${STOP_HOST}:${server.port}/probe.html?n=${attempt}`);
        const page = await finishedPage(tab, Math.max(timeout - (Date.now() - started), 1000));
        win.gBrowser.removeTab(tab);
        if ( page.finished && adRequests() === before ) {
            return { blocked: true, afterMs: Date.now() - started, attempts: attempt };
        }
        await sleep(2000);
    }
    return { blocked: false, afterMs: Date.now() - started, leaked: adRequests() };
};

const runStopBusy = async function() {
    const report = {};
    const checks = {};
    let failure = null;
    const server = new TestServer(stopRoutes);
    server.start();
    try {
        const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
        const addon = await new Promise(resolve => { AddonManager.getAddonByID(addonData.id, resolve); });
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const busyURL = n => `http://${STOP_HOST}:${server.port}/busy.html?n=${n}`;
        // The add-on that comes back: no scenario of its own, the same log.
        prefs.setCharPref('scenario', '');
        prefs.setBoolPref('keepConsoleLog', true);

        // Stopped while booting: uBO holds the page's requests.
        const ext = await waitFor(( ) => extension, 30000, 'the extension');
        const tab1 = win.gBrowser.addTab(busyURL(1));
        await sleep(2000);
        report.booting = {};
        try {
            report.booting.uboWasReady = Cu.waiveXrays(ext.background.window).µBlock.readyToFilter === true;
        } catch {
            report.booting.uboWasReady = false;
        }
        let stoppedAt = Date.now();
        addon.userDisabled = true;
        report.booting.page = await finishedPage(tab1, 20000);
        await sleep(2000);
        report.booting.errors = errorsSince(stoppedAt);
        win.gBrowser.removeTab(tab1);

        addon.userDisabled = false;
        report.restart1 = await probeBlocking(win, server, 90000);
        const dialog = Services.ww.openWindow(null, 'chrome://global/content/config.xul',
            '_blank', 'chrome,dialog=no,resizable', null);
        await sleep(1000);

        // Stopped while filtering: the document half read by uBO's HTML
        // filter, an image and an XHR in flight.
        const tab2 = win.gBrowser.addTab(busyURL(2));
        await sleep(1500);
        stoppedAt = Date.now();
        addon.userDisabled = true;
        report.filtering = { page: await finishedPage(tab2, 20000) };
        await sleep(2000);
        report.filtering.errors = errorsSince(stoppedAt);
        win.gBrowser.removeTab(tab2);
        dialog.close();

        addon.userDisabled = false;
        report.restart2 = await probeBlocking(win, server, 90000);
    } catch (ex) {
        failure = String(ex);
    } finally {
        server.stop();
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { booting = {}, filtering = {}, restart1 = {}, restart2 = {} } = report;
    const page1 = booting.page || {}, page2 = filtering.page || {};
    checks.bootingWasBooting = pass(booting.uboWasReady === false, booting.uboWasReady);
    checks.bootingPageFinished = pass(page1.finished === true && page1.whole === true, page1);
    checks.bootingNoRuntimeErrors = pass(booting.errors !== undefined && booting.errors.runtime.length === 0,
        booting.errors && booting.errors.runtime);
    checks.restart1Blocks = pass(restart1.blocked === true, restart1);
    checks.filteringPageFinished = pass(page2.finished === true && page2.whole === true, page2);
    checks.filteringNoRuntimeErrors = pass(filtering.errors !== undefined && filtering.errors.runtime.length === 0,
        filtering.errors && filtering.errors.runtime);
    checks.restart2Blocks = pass(restart2.blocked === true, restart2);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        booting,
        restart1,
        filtering,
        restart2,
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Pages: uBO's pages when the runtime stops. A runtime.reload() keeps them,
// reloaded and working with the new runtime. A disable closes them, as
// Firefox does: a window left with none of its tabs keeps a new one, the
// logger's popup window goes, a page uBO strict-blocked loads in the tab of
// its document-blocked.html. Nothing logged by the runtime or by uBO's
// pages. The add-on that comes back runs no scenario.

const runPages = async function() {
    const report = {};
    const server = new TestServer(path => path === '/target.html'
        ? { type: 'text/html; charset=utf-8', body: '<!doctype html><title>target</title><p>target</p>' }
        : { status: 404, type: 'text/plain', body: '' });
    server.start();
    const BROWSER_URL = 'chrome://browser/content/browser.xul';
    const openBrowserWindow = (url, features) => {
        const arg = Cc['@mozilla.org/supports-string;1'].createInstance(Ci.nsISupportsString);
        arg.data = url;
        return Services.ww.openWindow(null, BROWSER_URL, '_blank', features, arg);
    };
    try {
        const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
        const addon = await new Promise(resolve => { AddonManager.getAddonByID(addonData.id, resolve); });
        prefs.setCharPref('scenario', '');
        prefs.setBoolPref('keepConsoleLog', true);
        const { ext, bgWindow } = await whenUBOReady();
        const base = ext.getURL('');
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const pageIn = (browser, path) => waitFor(( ) => {
            const d = browser.contentDocument;
            return d && d.readyState === 'complete' && d.documentURI.startsWith(`${base}${path}`) ? d : null;
        }, 30000, path);
        const dashboardReady = (browser, oldDoc = null) => waitFor(( ) => {
            const d = browser.contentDocument;
            return d && d !== oldDoc && d.documentURI.startsWith(`${base}dashboard.html`) && d.body &&
                d.readyState === 'complete' && d.body.classList.contains('notReady') === false ? d : null;
        }, 60000, 'the dashboard ready');

        // runtime.reload() as a dashboard pane has just started loading:
        // the dashboard stays, is reloaded, and works; the pane cut short
        // logs nothing.
        const dashTab = win.gBrowser.addTab(`${base}dashboard.html`);
        const oldDoc = await dashboardReady(dashTab.linkedBrowser);
        await sleep(1000);
        const paneURL = `${base}1p-filters.html`;
        const paneCreated = new Promise(resolve => {
            const observer = {
                observe(doc) {
                    if ( doc.documentURI !== paneURL ) { return; }
                    Services.obs.removeObserver(observer, 'document-element-inserted');
                    resolve(doc);
                },
            };
            Services.obs.addObserver(observer, 'document-element-inserted', false);
        });
        oldDoc.defaultView.location.hash = '#1p-filters.html';
        const paneDoc = await paneCreated;
        let paneAtStop = '';
        ext.onShutdown(( ) => { paneAtStop = paneDoc.readyState; });
        const reloadAt = Date.now();
        callBackground(bgWindow, 'runtime.reload');
        await waitFor(( ) => extension !== null && extension !== ext, 30000, 'the new runtime');
        await whenUBOReady();
        const newDoc = await dashboardReady(dashTab.linkedBrowser, oldDoc).catch(( ) => null);
        await sleep(2000);
        const newPane = newDoc && newDoc.getElementById('iframe').contentDocument;
        report.reload = {
            paneAtStop,
            tabOpen: dashTab.parentNode !== null,
            reloaded: newDoc !== null,
            pane: newPane ? `${newPane.documentURI.replace(base, '')} ${newPane.readyState}` : null,
            errors: errorsSince(reloadAt),
        };

        // A disable: the dashboard tab in the main window, a window with
        // only the dashboard, the logger in a popup window, a page uBO
        // blocked.
        const targetURL = `http://127.0.0.1:${server.port}/target.html`;
        const blockedURL = `${base}document-blocked.html?details=${encodeURIComponent(JSON.stringify({
            url: targetURL, hn: '127.0.0.1', dn: '127.0.0.1', fs: '||127.0.0.1^',
        }))}`;
        const blockedTab = win.gBrowser.addTab(blockedURL);
        await pageIn(blockedTab.linkedBrowser, 'document-blocked.html');
        const soloWin = openBrowserWindow(`${base}dashboard.html`, 'chrome,dialog=no,all');
        const popupWin = openBrowserWindow(`${base}logger-ui.html`,
            'chrome,dialog=no,resizable,minimizable,scrollbars');
        await waitFor(( ) => soloWin.gBrowser && popupWin.gBrowser, 10000, 'the windows');
        await pageIn(soloWin.gBrowser.selectedBrowser, 'dashboard.html');
        await pageIn(popupWin.gBrowser.selectedBrowser, 'logger-ui.html');
        await sleep(1000);
        const disableAt = Date.now();
        addon.userDisabled = true;
        await waitFor(( ) => blockedTab.linkedBrowser.currentURI.spec === targetURL, 10000, 'the blocked page')
            .catch(( ) => {});
        await sleep(2000);
        const ownURLs = w => w.closed || !w.gBrowser ? [] : Array.from(w.gBrowser.tabs,
            t => t.linkedBrowser.currentURI.spec).filter(u => u.startsWith(base));
        report.disable = {
            mainWindowOwnTabs: ownURLs(win),
            mainWindowTabs: win.gBrowser.tabs.length,
            dashTabGone: dashTab.parentNode === null,
            blockedTab: blockedTab.parentNode === null ? 'closed' : blockedTab.linkedBrowser.currentURI.spec,
            soloWindow: soloWin.closed ? 'closed' : Array.from(soloWin.gBrowser.tabs,
                t => t.linkedBrowser.currentURI.spec),
            popupWasPopup: popupWin.closed ? null : popupWin.toolbar.visible === false,
            popupWindowClosed: popupWin.closed,
            errors: errorsSince(disableAt),
        };
        if ( soloWin.closed === false ) { soloWin.close(); }
        if ( popupWin.closed === false ) { popupWin.close(); }
        addon.userDisabled = false;
        await sleep(3000);
    } catch (ex) {
        report.error = String(ex);
    } finally {
        server.stop();
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { reload = {}, disable = {} } = report;
    const noErrors = e => e !== undefined && e.runtime.length === 0 && e.ubo.length === 0;
    const tabsClosed = disable.dashTabGone === true &&
        Array.isArray(disable.mainWindowOwnTabs) && disable.mainWindowOwnTabs.length === 0;
    const windowKept = Array.isArray(disable.soloWindow) && disable.soloWindow.length === 1 &&
        disable.soloWindow[0].startsWith('moz-extension:') === false;
    const checks = {
        reloadCutsPaneShort: pass(reload.paneAtStop === 'loading' || reload.paneAtStop === 'interactive',
            reload.paneAtStop),
        reloadKeepsTab: pass(reload.tabOpen === true, reload.tabOpen),
        reloadReloads: pass(reload.reloaded === true && reload.pane === '1p-filters.html complete', reload),
        reloadNoErrors: pass(noErrors(reload.errors), reload.errors),
        disableClosesTabs: pass(tabsClosed, [ disable.dashTabGone, disable.mainWindowOwnTabs ]),
        disableKeepsWindow: pass(windowKept, disable.soloWindow),
        disableClosesPopup: pass(disable.popupWindowClosed === true, disable.popupWindowClosed),
        disableLoadsBlocked: pass(typeof disable.blockedTab === 'string' && disable.blockedTab.endsWith('/target.html'),
            disable.blockedTab),
        disableNoErrors: pass(noErrors(disable.errors), disable.errors),
    };
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        reload,
        disable,
        error: report.error,
    };
    return report;
};

/******************************************************************************/

const PORT_REPOSITORY = 'https://github.com/SecondCityOsD/uBlock';

// uBO's dashboard controls which took their event from `window.event`, a
// global UXP lacks: the Filter lists pane's two settings (the change threw,
// the setting never saved), and the dashboard holding back a page with
// unsaved My filters edits (its beforeunload handler threw: the page went
// without asking). The page is asked as the browser asks before closing a
// tab (nsIContentViewer.permitUnload()), its prompt answered by the test.
// Then the port's About and Support panes: the add-on's own version, links
// to the port's repository, the note on where to report what.
const runDashboard = async function() {
    const report = {};
    const startedAt = Date.now();
    let tab = null;
    try {
        // A page may ask only after the user used it, where the browser has
        // that rule; the test's edits are no user's.
        Services.prefs.setBoolPref('dom.require_user_interaction_for_beforeunload', false);
        const { ext, µb } = await whenUBOReady();
        const base = ext.getURL('');
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        tab = win.gBrowser.addTab(`${base}dashboard.html#3p-filters.html`);
        win.gBrowser.selectedTab = tab;
        const browser = tab.linkedBrowser;
        const paneOf = path => waitFor(( ) => {
            const frame = browser.contentDocument.getElementById('iframe');
            const pane = frame && frame.contentDocument;
            return pane && pane.documentURI === `${base}${path}` && pane.readyState === 'complete' ? pane : null;
        }, 30000, path);
        const top = await dashboardReady(browser);
        let pane = await paneOf('3p-filters.html');
        await sleep(1000);
        report.settings = {};
        for ( const id of [ 'autoUpdate', 'suspendUntilListsAreLoaded' ] ) {
            const before = µb.userSettings[id] === true;
            const settled = value => waitFor(( ) => µb.userSettings[id] === value, 5000, id)
                .then(( ) => true, ( ) => false);
            const input = pane.getElementById(id);
            input.click();
            const changed = await settled(!before);
            input.click();
            const restored = await settled(before);
            report.settings[id] = { before, changed, restored };
        }

        top.defaultView.location.hash = '#1p-filters.html';
        pane = await paneOf('1p-filters.html');
        const editor = await waitFor(( ) => {
            const node = pane.querySelector('.CodeMirror');
            return node && Cu.waiveXrays(node).CodeMirror;
        }, 10000, 'the My filters editor');
        await sleep(500);
        const viewer = browser.docShell.contentViewer;
        const paneWindow = Cu.waiveXrays(pane.defaultView);
        // The browser's "leave page?" prompt runs a nested event loop, where
        // a timer finds it and answers "Stay on page" (button 1).
        const ask = ( ) => {
            const state = {
                paneSaysUnsaved: paneWindow.hasUnsavedData() === true,
                prompted: '',
            };
            const deadline = Date.now() + 10000;
            let timer;
            const answer = ( ) => {
                for ( const prompt of win.gBrowser.getTabModalPromptBox(browser).listPrompts() ) {
                    state.prompted = 'tab-modal';
                    prompt.onButtonClick(1);
                    return;
                }
                const windows = Services.wm.getEnumerator(null);
                while ( windows.hasMoreElements() ) {
                    const dialog = windows.getNext();
                    if ( dialog.location.href !== 'chrome://global/content/commonDialog.xul' ) { continue; }
                    state.prompted = 'window-modal';
                    dialog.document.documentElement.cancelDialog();
                    return;
                }
                if ( Date.now() < deadline ) { timer = setTimeout(answer, 100); }
            };
            timer = setTimeout(answer, 100);
            try {
                state.leaveAllowed = viewer.permitUnload();
            } finally {
                clearTimeout(timer);
            }
            return state;
        };
        const saved = editor.getValue();
        editor.setValue(`${saved}\n||uxp-unsaved.test^`);
        await sleep(300);
        report.unsaved = ask();
        editor.setValue(saved);
        await sleep(300);
        report.saved = ask();

        // The port's own About and Support: its version, its links, where
        // to report what.
        const pageReady = (path, ready) => {
            const pageTab = win.gBrowser.addTab(`${base}${path}`);
            return waitFor(( ) => {
                const doc = pageTab.linkedBrowser.contentDocument;
                return doc && doc.readyState === 'complete' && ready(doc) ? { doc, pageTab } : null;
            }, 30000, path);
        };
        const about = await pageReady('about.html',
            doc => doc.getElementById('aboutNameVer').textContent !== '');
        report.about = {
            nameVer: about.doc.getElementById('aboutNameVer').textContent,
            links: Array.from(about.doc.querySelectorAll(
                '[data-i18n="aboutPrivacyPolicy"], [data-i18n="aboutChangelog"], [data-i18n="aboutCode"]'
            ), a => a.href),
        };
        win.gBrowser.removeTab(about.pageTab);
        const support = await pageReady('support.html',
            doc => doc.getElementById('uxpBugReport').getAttribute('data-url').includes('body='));
        const reportURL = new support.doc.defaultView.URL(
            support.doc.getElementById('uxpBugReport').getAttribute('data-url')
        );
        report.support = {
            noteShown: support.doc.querySelector('.uxp').getBoundingClientRect().height > 0 &&
                support.doc.querySelector('[data-i18n="uxpSupportP2"]').textContent.includes('Firefox'),
            reportTo: `${reportURL.origin}${reportURL.pathname}`,
            reportHasVersion: reportURL.searchParams.get('body').includes(`uBlock Origin: ${addonData.version}`),
        };
        win.gBrowser.removeTab(support.pageTab);
    } catch (ex) {
        report.error = String(ex);
    }
    if ( tab !== null && tab.parentNode !== null ) {
        tab.ownerGlobal.gBrowser.removeTab(tab);
    }
    report.errors = errorsSince(startedAt);
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { settings = {}, unsaved = {}, saved = {}, about = {}, support = {}, errors } = report;
    const saves = id => settings[id] !== undefined &&
        settings[id].changed === true && settings[id].restored === true;
    const checks = {
        autoUpdateSaves: pass(saves('autoUpdate'), settings.autoUpdate),
        suspendSaves: pass(saves('suspendUntilListsAreLoaded'), settings.suspendUntilListsAreLoaded),
        unsavedAsks: pass(unsaved.paneSaysUnsaved === true && unsaved.prompted !== '' &&
            unsaved.leaveAllowed === false, unsaved),
        savedLeaves: pass(saved.paneSaysUnsaved === false && saved.prompted === '' &&
            saved.leaveAllowed === true, saved),
        aboutVersion: pass(about.nameVer === `uBlock Origin ${addonData.version}`, about.nameVer),
        aboutLinks: pass(Array.isArray(about.links) && about.links.length === 3 &&
            about.links.every(href => href === PORT_REPOSITORY || href.startsWith(`${PORT_REPOSITORY}/`)),
            about.links),
        supportNote: pass(support.noteShown === true, support.noteShown),
        supportReport: pass(support.reportTo === `${PORT_REPOSITORY}/issues/new` &&
            support.reportHasVersion === true, support),
        noErrors: pass(errors.runtime.length === 0 && errors.ubo.length === 0, errors),
    };
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        settings,
        unsaved,
        saved,
        about,
        support,
        error: report.error,
    };
    return report;
};

/******************************************************************************/

// Other ad blockers beside the port: legacy uBO 1.16.6.1, installed by
// tools/uxp-test.mjs as when someone switches, and a stand-in the test
// installs, a temporary add-on named "Test Ad Blocker" (found by its name).
// Each runs beside the port, with its own button; the port's notice names
// the other blocker, its buttons disable it, or keep it (not asked about
// again); several blockers are named in one notice, disabled together.
// Legacy uBO's uninstall, which deletes its whole pref branch, leaves the
// port's prefs (its UUID: its data) as they were, and the port still blocks.
const LEGACY_ID = 'uBlock0@raymondhill.net';
const STAND_IN_ID = 'test-ad-blocker@uxp-test';
const OTHER_BLOCKERS_NOTICE = 'ublock-uxp-other-blockers';

// A restartless add-on with nothing in it but its name.
const installStandInBlocker = function(AddonManager) {
    const targets = [
        '{8de7fcbb-c55c-4fbe-bfc5-fc555c87dbc4}',   // Pale Moon
        '{ec8030f7-c20a-464f-9b0e-13a3a9e97384}',   // Basilisk
    ].map(id => '<em:targetApplication><Description>' +
        `<em:id>${id}</em:id><em:minVersion>1.0</em:minVersion><em:maxVersion>*</em:maxVersion>` +
        '</Description></em:targetApplication>'
    ).join('');
    const dir = outDir.clone();
    dir.append('test-ad-blocker');
    if ( dir.exists() ) { dir.remove(true); }
    dir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o755);
    writeText('test-ad-blocker/install.rdf', '<?xml version="1.0"?>' +
        '<RDF xmlns="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:em="http://www.mozilla.org/2004/em-rdf#">' +
        '<Description about="urn:mozilla:install-manifest">' +
        `<em:id>${STAND_IN_ID}</em:id><em:version>1.0</em:version><em:type>2</em:type>` +
        `<em:name>Test Ad Blocker</em:name><em:bootstrap>true</em:bootstrap>${targets}` +
        '</Description></RDF>');
    writeText('test-ad-blocker/bootstrap.js',
        'function install() {}\nfunction uninstall() {}\nfunction startup() {}\nfunction shutdown() {}\n');
    // UXP has no temporary installs: zipped, installed as any XPI is.
    const xpi = outDir.clone();
    xpi.append('test-ad-blocker.xpi');
    const zip = Cc['@mozilla.org/zipwriter;1'].createInstance(Ci.nsIZipWriter);
    zip.open(xpi, 0x04 | 0x08 | 0x20);   // PR_RDWR | PR_CREATE_FILE | PR_TRUNCATE
    for ( const name of [ 'install.rdf', 'bootstrap.js' ] ) {
        const file = dir.clone();
        file.append(name);
        zip.addEntryFile(name, Ci.nsIZipWriter.COMPRESSION_DEFAULT, file, false);
    }
    zip.close();
    return new Promise((resolve, reject) => {
        AddonManager.getInstallForFile(xpi, install => {
            install.addListener({
                onInstallEnded: ( ) => { resolve(); },
                onInstallFailed: ( ) => { reject(new Error(`stand-in install failed: ${install.error}`)); },
            });
            install.install();
        });
    });
};

const runLegacy = async function() {
    const report = {};
    const startedAt = Date.now();
    const server = new TestServer(stopRoutes);
    server.start();
    try {
        const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
        const addonOf = id => new Promise(resolve => { AddonManager.getAddonByID(id, resolve); });
        const until = async (test, timeout) => {
            const deadline = Date.now() + timeout;
            for (;;) {
                if ( await test() ) { return true; }
                if ( Date.now() > deadline ) { return false; }
                await sleep(250);
            }
        };
        const isActive = async (id, want) => {
            const addon = await addonOf(id);
            return addon !== null && addon.isActive === want;
        };
        const setEnabled = async (id, enabled) => {
            (await addonOf(id)).userDisabled = enabled === false;
            await until(( ) => isActive(id, enabled), 10000);
        };
        await whenUBOReady();
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const doc = win.document;
        const box = doc.getElementById('global-notificationbox') || win.gBrowser.getNotificationBox();
        const notice = ( ) => box.getNotificationWithValue(OTHER_BLOCKERS_NOTICE);
        const buttonsOf = shown => Array.from(shown.querySelectorAll('button'),
            b => b.label || b.getAttribute('label')).filter(Boolean);
        const clickNotice = label => {
            Array.from(notice().querySelectorAll('button'))
                .find(b => (b.label || b.getAttribute('label')) === label)
                .click();
        };
        const ourPrefs = ( ) => Services.prefs.getChildList('extensions.ublock-uxp.', {}).sort();
        const addonState = addon => addon === null
            ? 'removed'
            : `${addon.version} ${addon.isActive ? 'active' : 'inactive'}`;
        const state = async ( ) => {
            const shown = notice();
            return {
                legacy: addonState(await addonOf(LEGACY_ID)),
                standIn: addonState(await addonOf(STAND_IN_ID)),
                notice: shown === null ? null : shown.label,
                buttons: shown === null ? [] : buttonsOf(shown),
                ourButton: doc.getElementById('ublock-uxp-button') !== null,
                legacyButton: doc.querySelector('[id="uBlock0-legacy-button"], [id="ublock0-button"]') !== null,
            };
        };

        // Legacy uBO beside the port, at launch.
        await until(( ) => notice() !== null, 30000);
        report.together = await state();
        report.together.legacyPrefs = Services.prefs.getChildList('extensions.ublock0.', {}).length;
        report.noticeScreenshot = notice() === null ? null : saveScreenshot(win, win, {
            left: 0, top: win.innerHeight - 160, width: Math.min(win.innerWidth, 1400), height: 160,
        }, 'other-blockers-notice.png');

        // Its "Disable" button.
        clickNotice('Disable uBlock Origin 1.16.6.1');
        await until(( ) => isActive(LEGACY_ID, false), 10000);
        await sleep(500);
        report.disabled = await state();

        // Enabled again: asked again.
        await setEnabled(LEGACY_ID, true);
        await until(( ) => notice() !== null, 10000);
        report.reenabled = await state();

        // "Keep both enabled": not asked about again.
        clickNotice('Keep both enabled');
        await until(( ) => notice() === null, 5000);
        await setEnabled(LEGACY_ID, false);
        await setEnabled(LEGACY_ID, true);
        await sleep(2000);
        report.kept = await state();
        report.kept.pref = readAnyPref('extensions.ublock-uxp.otherBlockersKept');

        // Another ad blocker, found by its name: named alone, legacy uBO kept.
        await installStandInBlocker(AddonManager);
        await until(( ) => notice() !== null, 10000);
        report.standIn = await state();

        // Nothing kept any more: both named in one notice, disabled together.
        Services.prefs.clearUserPref('extensions.ublock-uxp.otherBlockersKept');
        await setEnabled(STAND_IN_ID, false);
        await setEnabled(STAND_IN_ID, true);
        await until(( ) => notice() !== null && notice().label.includes('Test Ad Blocker') &&
            notice().label.includes('1.16.6.1'), 10000);
        report.several = await state();
        clickNotice('Disable them');
        await until(async ( ) => await isActive(LEGACY_ID, false) && await isActive(STAND_IN_ID, false), 10000);
        await sleep(500);
        report.severalDisabled = await state();

        // Legacy uBO uninstalled: its cleanup deletes extensions.ublock0.*.
        (await addonOf(STAND_IN_ID)).uninstall();
        const prefsBefore = ourPrefs();
        const uuidBefore = readAnyPref('extensions.ublock-uxp.uuid');
        (await addonOf(LEGACY_ID)).uninstall();
        await until(async ( ) => await addonOf(LEGACY_ID) === null, 10000);
        await sleep(1000);
        report.uninstalled = await state();
        Object.assign(report.uninstalled, {
            legacyPrefsLeft: Services.prefs.getChildList('extensions.ublock0.', {}),
            ourPrefsKept: JSON.stringify(ourPrefs()) === JSON.stringify(prefsBefore),
            uuidKept: uuidBefore !== '' && readAnyPref('extensions.ublock-uxp.uuid') === uuidBefore,
            blocking: await probeBlocking(win, server, 60000),
        });
    } catch (ex) {
        report.error = `${ex}\n${ex && ex.stack}`;
    }
    server.stop();
    const errors = errorsSince(startedAt);
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const {
        together = {}, disabled = {}, reenabled = {}, kept = {},
        standIn = {}, several = {}, severalDisabled = {}, uninstalled = {},
    } = report;
    const legacy = '1.16.6.1';
    const named = (s, ...names) => typeof s.notice === 'string' && names.every(n => s.notice.includes(n));
    const checks = {
        bothRun: pass(together.legacy === `${legacy} active` && together.legacyPrefs > 0 &&
            together.ourButton === true && together.legacyButton === true, together),
        noticeNamesIt: pass(named(together, `uBlock Origin ${legacy}`, 'uBlock Origin for Pale Moon and Basilisk') &&
            JSON.stringify(together.buttons) === JSON.stringify([ `Disable uBlock Origin ${legacy}`, 'Keep both enabled' ]),
        together),
        disableDisables: pass(disabled.legacy === `${legacy} inactive` && disabled.notice === null &&
            disabled.legacyButton === false && disabled.ourButton === true, disabled),
        askedAgainWhenEnabled: pass(reenabled.legacy === `${legacy} active` && reenabled.notice !== null,
            reenabled),
        keepRemembered: pass(typeof kept.pref === 'string' && kept.pref.includes(LEGACY_ID) &&
            kept.notice === null && kept.legacy === `${legacy} active`, kept),
        anyBlockerByName: pass(standIn.standIn === '1.0 active' && named(standIn, 'Test Ad Blocker 1.0') &&
            standIn.notice.includes(legacy) === false, standIn),
        severalInOne: pass(named(several, 'Test Ad Blocker 1.0', `uBlock Origin ${legacy}`) &&
            JSON.stringify(several.buttons) === JSON.stringify([ 'Disable them', 'Keep all enabled' ]), several),
        severalDisabled: pass(severalDisabled.legacy === `${legacy} inactive` &&
            severalDisabled.standIn === '1.0 inactive' && severalDisabled.notice === null, severalDisabled),
        legacyCleanupRan: pass(uninstalled.legacy === 'removed' &&
            Array.isArray(uninstalled.legacyPrefsLeft) && uninstalled.legacyPrefsLeft.length === 0,
        uninstalled.legacyPrefsLeft),
        oursKept: pass(uninstalled.ourPrefsKept === true && uninstalled.uuidKept === true &&
            uninstalled.ourButton === true, uninstalled),
        stillBlocks: pass(uninstalled.blocking !== undefined && uninstalled.blocking.blocked === true,
            uninstalled.blocking),
        noErrors: pass(errors.runtime.length === 0 && errors.ubo.length === 0, errors),
    };
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        together,
        disabled,
        reenabled,
        kept,
        standIn,
        several,
        severalDisabled,
        uninstalled,
        noticeScreenshot: report.noticeScreenshot,
        error: report.error,
    };
    return report;
};

/******************************************************************************/

// Upgrade: the add-on installed again over itself while it runs, as an
// update installs (ADDON_UPGRADE), with a dashboard tab open and the popup
// used before. The instance that comes back runs the second stage: uBO
// ready and blocking, the dashboard tab reloaded and working, one button,
// at most one keyset (none without shortcuts), Basilisk's one panelview, no
// popup left (nothing left by the runtime that stopped), nothing logged by the runtime or uBO since the upgrade.

const UPGRADE_MARK = 'uxpBeforeUpgrade';

const openPopupOf = function(win) {
    if ( Services.appinfo.name !== 'Basilisk' ) {
        win.document.getElementById('ublock-uxp-button').doCommand();
        return;
    }
    const { CustomizableUI } = Cu.import('resource:///modules/CustomizableUI.jsm', {});
    CustomizableUI.getWidget('ublock-uxp-button').forWindow(win).node.dispatchEvent(
        new win.CustomEvent('command', { bubbles: true, cancelable: true })
    );
};

const popupLoaded = win => waitFor(( ) => {
    const browser = findPopupBrowser(win);
    const doc = browser && browser.contentDocument;
    const hostname = doc && doc.getElementById('hostname');
    return hostname && hostname.textContent.trim() !== '' ? browser : null;
}, 30000, 'the popup');

const dashboardIn = function(win, base) {
    return Array.from(win.gBrowser.tabs).find(tab =>
        tab.linkedBrowser.currentURI.spec.startsWith(`${base}dashboard.html`)
    ) || null;
};

const dashboardReady = browser => waitFor(( ) => {
    const doc = browser.contentDocument;
    return doc && doc.readyState === 'complete' && doc.body &&
        doc.body.classList.contains('notReady') === false ? doc : null;
}, 60000, 'the dashboard ready');

const upgradeStage1 = async function() {
    const { ext } = await whenUBOReady();
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    const tab = win.gBrowser.addTab(ext.getURL('dashboard.html'));
    const doc = await dashboardReady(tab.linkedBrowser);
    doc.documentElement.dataset[UPGRADE_MARK] = 'true';
    openPopupOf(win);
    const browser = await popupLoaded(win);
    const panel = panelOf(browser);
    if ( panel !== null ) { panel.hidePopup(); }
    await sleep(1000);
    prefs.setIntPref('upgradeStage', 2);
    prefs.setCharPref('upgradeAt', String(Date.now()));
    prefs.setBoolPref('keepConsoleLog', true);
    // A copy of the installed package, installed over it; or another one
    // (--pref=extensions.ublock-uxp.uxpTest.upgradeTo=<path>).
    const copy = outDir.clone();
    copy.append('upgrade.xpi');
    if ( copy.exists() ) { copy.remove(false); }
    const upgradeTo = getPref('upgradeTo', '');
    let next = addonData.installPath;
    if ( upgradeTo !== '' ) {
        next = Cc['@mozilla.org/file/local;1'].createInstance(Ci.nsIFile);
        next.initWithPath(upgradeTo);
    }
    next.copyTo(outDir, 'upgrade.xpi');
    const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});
    AddonManager.getInstallForFile(copy, install => { install.install(); });
    // This instance stops; the next one runs the second stage.
    return new Promise(( ) => {});
};

const upgradeStage2 = async function() {
    const report = {};
    const upgradeAt = parseInt(getPref('upgradeAt', '0'), 10);
    const server = new TestServer(stopRoutes);
    server.start();
    try {
        const { ext, µb } = await whenUBOReady();
        report.readyAfter = µb.supportStats.allReadyAfter;
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const doc = win.document;
        const tab = dashboardIn(win, ext.getURL(''));
        if ( tab === null ) {
            report.dashboard = { open: false };
        } else {
            const dashboard = await dashboardReady(tab.linkedBrowser).catch(( ) => null);
            report.dashboard = {
                open: true,
                reloaded: dashboard !== null &&
                    dashboard.documentElement.dataset[UPGRADE_MARK] === undefined,
                ready: dashboard !== null,
            };
        }
        openPopupOf(win);
        report.popup = await popupLoaded(win).then(( ) => 'loaded', ex => String(ex));
        const browser = findPopupBrowser(win);
        const panel = browser && panelOf(browser);
        if ( panel && typeof panel.hidePopup === 'function' ) {
            // A panel still opening ignores hidePopup() (seen on a busy
            // machine): closed once open.
            await waitFor(( ) => panel.state === 'open', 5000, 'the panel open').catch(( ) => {});
            panel.hidePopup();
        }
        // Counted with the popup closed: shown, Basilisk's panelview is in
        // a panel's anonymous content, which querySelectorAll() misses.
        await waitFor(( ) => (!panel || panel.state === 'closed') && findPopupBrowser(win) === null,
            5000, 'the popup closed').catch(( ) => {});
        await sleep(500);
        report.parts = {
            buttons: doc.querySelectorAll('[id="ublock-uxp-button"]').length,
            keysets: doc.querySelectorAll('[id="ublock-uxp-commands"]').length,
            views: doc.querySelectorAll(`[id="${POPUP_VIEW_ID}"]`).length,
            popupBrowsers: doc.querySelectorAll('.ublock-uxp-popup-browser').length +
                (doc.getElementById(POPUP_VIEW_ID)
                    ? doc.getElementById(POPUP_VIEW_ID).querySelectorAll('.ublock-uxp-popup-browser').length
                    : 0),
        };
        // A script which runs in the page itself: its chrome package is the
        // new version's (PageScripts in api-content.js).
        const { pageScripts } = extension.contentScripts;
        const text = '\u0639 \u{1F600} \u00E9';
        const entry = pageScripts.acquire(`window.uxpText = '${text}';`);
        const target = win.gBrowser.addTab('about:blank');
        Services.scriptloader.loadSubScriptWithOptions(entry.url, {
            target: target.linkedBrowser.contentWindow, charset: 'UTF-8', ignoreCache: true,
        });
        const got = Cu.waiveXrays(target.linkedBrowser.contentWindow).uxpText;
        report.pageScript = { ok: got === text, got };
        win.gBrowser.removeTab(target);
        pageScripts.release(entry);
        report.pageScript.gone = pageScripts.bytesAt(`/${entry.number}.js`) === null;
        report.blocking = await probeBlocking(win, server, 60000);
        report.errors = errorsSince(upgradeAt);
    } catch (ex) {
        report.error = String(ex);
    } finally {
        server.stop();
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { dashboard = {}, parts = {}, blocking = {}, errors } = report;
    const isBasilisk = Services.appinfo.name === 'Basilisk';
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks: {
            ready: pass(typeof report.readyAfter === 'string', report.readyAfter),
            dashboardReloaded: pass(dashboard.open === true && dashboard.reloaded === true &&
                dashboard.ready === true, dashboard),
            popup: pass(report.popup === 'loaded', report.popup),
            oneOfEach: pass(parts.buttons === 1 && parts.keysets <= 1 &&
                parts.views === (isBasilisk ? 1 : 0) && parts.popupBrowsers === 0, parts),
            pageScript: pass(report.pageScript && report.pageScript.ok && report.pageScript.gone, report.pageScript),
            blocks: pass(blocking.blocked === true, blocking),
            noErrors: pass(errors !== undefined && errors.runtime.length === 0 && errors.ubo.length === 0,
                errors),
        },
        readyAfter: report.readyAfter,
        error: report.error,
    };
    return report;
};

const runUpgrade = ( ) => getPref('upgradeStage', 1) === 1 ? upgradeStage1() : upgradeStage2();

/******************************************************************************/

// Stalls: what blocks the browser's main thread, its only one, while uBO
// builds its engines: on a first install, on a reload of all its lists (as
// after a list update), and while it saves its selfie. A heartbeat every
// 16 ms from the add-on's start: any gap is a freeze the user feels.

const stalls = { started: 0, gaps: [], timer: null };

const startStallMonitor = function() {
    stalls.started = Date.now();
    let last = stalls.started;
    const tick = ( ) => {
        const now = Date.now();
        const gap = now - last - 16;
        if ( gap >= 50 ) { stalls.gaps.push({ at: now - gap, ms: gap }); }
        last = now;
        stalls.timer = setTimeout(tick, 16);
    };
    stalls.timer = setTimeout(tick, 16);
};

// The gaps between two moments: the longest, how many above 100 ms, and the
// three longest, with when they began (ms after `from`).
const stallsBetween = function(from, to) {
    const gaps = stalls.gaps.filter(g => g.at >= from && g.at < to);
    return {
        longestStallMs: gaps.reduce((max, g) => Math.max(max, g.ms), 0),
        stallsOver100ms: gaps.filter(g => g.ms > 100).length,
        longest: gaps.slice().sort((a, b) => b.ms - a.ms).slice(0, 3)
            .map(g => `${g.ms} ms at +${g.at - from} ms`),
    };
};

// The bytes under `file`.
const sizeOf = function(file) {
    if ( file.exists() === false ) { return 0; }
    if ( file.isDirectory() === false ) { return file.fileSize; }
    let total = 0;
    const entries = file.directoryEntries;
    while ( entries.hasMoreElements() ) {
        total += sizeOf(entries.getNext().QueryInterface(Ci.nsIFile));
    }
    return total;
};

// What uBO's data weighs on disk, in MB: its cache's IndexedDB (the
// moz-extension origin's), and the browser's own IndexedDB, which holds
// storage.local and whatever else chrome code keeps there.
const storageSizes = function() {
    const storage = Services.dirsvc.get('ProfD', Ci.nsIFile);
    storage.append('storage');
    const origins = storage.clone();
    origins.append('default');
    let cache = 0;
    if ( origins.exists() ) {
        const entries = origins.directoryEntries;
        while ( entries.hasMoreElements() ) {
            const entry = entries.getNext().QueryInterface(Ci.nsIFile);
            if ( entry.leafName.startsWith('moz-extension+++') ) { cache += sizeOf(entry); }
        }
    }
    const chrome = storage.clone();
    chrome.append('permanent');
    chrome.append('chrome');
    const mb = bytes => Math.round(bytes / 10485.76) / 100;
    return { uboCacheMB: mb(cache), chromeIndexedDBMB: mb(sizeOf(chrome)) };
};

// The keys the add-on's storage.local holds (api-core.js), or null.
const storageLocalKeys = addonId => new Promise(resolve => {
    const request = indexedDB.open(`uxp-webext-storage:${addonId}`, 1);
    request.onsuccess = ( ) => {
        const db = request.result;
        const keys = db.transaction('local', 'readonly').objectStore('local').getAllKeys();
        keys.onsuccess = ( ) => { db.close(); resolve(keys.result); };
        keys.onerror = ( ) => { db.close(); resolve(null); };
    };
    request.onerror = event => {
        event.preventDefault();
        resolve(null);
    };
});

// A µBlock method of the background page, its Promise awaited.
const callUBO = function(bgWindow, path, ...args) {
    const page = Cu.waiveXrays(bgWindow);
    const names = path.split('.');
    const method = names.pop();
    const target = names.reduce((object, name) => object[name], page.µBlock);
    return new Promise(resolve => {
        try {
            Promise.resolve(target[method](...args.map(a => Cu.cloneInto(a, page)))).then(
                ( ) => { resolve({}); },
                error => { resolve({ error: String(error && error.message || error) }); }
            );
        } catch (ex) {
            resolve({ error: String(ex && ex.message || ex) });
        }
    });
};

// How many filters each enabled list has, as the dashboard shows it. (How
// many are used depends on the order the lists load in: a filter two lists
// share is a duplicate in the second.)
const listCounts = function(µb) {
    const out = {};
    for ( const [ key, entry ] of Object.entries(plain(µb.availableFilterLists)) ) {
        if ( entry.off === true || entry.entryCount === undefined ) { continue; }
        out[key] = entry.entryCount;
    }
    return out;
};

// A test page: how long it takes, and whether its image at `blockedPath`
// reached the server. Opened while uBO reloads its lists: once uBO filters,
// a reload no longer holds network requests, and the engines from before
// still block (storage.js, onFilterListsReady()).
const testPage = async function(win, server, path, blockedPath) {
    const adRequests = ( ) => server.requests.filter(r => r.endsWith(blockedPath)).length;
    const before = adRequests();
    const t0 = Date.now();
    const tab = win.gBrowser.addTab(`http://${STOP_HOST}:${server.port}${path}?t=${t0}`);
    const page = await finishedPage(tab, 30000);
    const endedAt = Date.now();
    win.gBrowser.removeTab(tab);
    return {
        finished: page.finished,
        loadMs: endedAt - t0,
        endedAt,
        okImage: page.results && page.results.okImage === true,
        adBlocked: adRequests() === before,
    };
};

// Whether the page loaded fast, before the reload it was opened during
// ended, and with what it should block blocked.
const passedWhileReloading = (page, reloadEndedAt) =>
    page !== undefined && page.finished && page.loadMs < 3000 &&
        page.endedAt < reloadEndedAt && page.okImage && page.adBlocked;

const runStalls = async function() {
    const report = {};
    let failure = null;
    const server = new TestServer(stopRoutes);
    server.start();
    try {
        const { bgWindow, µb } = await whenUBOReady();
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        report.firstInstall = { readyAfterMs: Date.now() - stalls.started };
        await sleep(3000);
        Object.assign(report.firstInstall, stallsBetween(stalls.started, Date.now()));
        const countsBefore = listCounts(µb);

        // All lists reloaded, from their compiled form, as after a list
        // update; a page opened a second in. Then a filter added, which the
        // engines the reload swaps in may not have read: uBO loads the lists
        // again after it (storage.js, appendUserFilters()).
        let from = Date.now();
        let reloading = callUBO(bgWindow, 'loadFilterLists');
        await sleep(1000);
        report.pageDuringReload = await testPage(win, server, '/probe.html', '/uxp-blocked/probe.svg');
        await callUBO(bgWindow, 'createUserFilters', { filters: ADDED_FILTER });
        report.reload = await reloading;
        report.reload.durationMs = Date.now() - from;
        report.reload.endedAt = Date.now();
        report.reload.countsBefore = countsBefore;
        report.reload.countsAfter = listCounts(µb);
        await sleep(3000);
        Object.assign(report.reload, stallsBetween(from, Date.now()));
        // The load the added filter brought about, once done: none at all
        // would leave it out of the engines swapped in.
        await waitFor(( ) => Cu.waiveXrays(bgWindow).µBlock.filterListsLoading() === undefined,
            60000, 'the load after the added filter');
        report.pageWithAddedFilter = await testPage(win, server, '/added.html', '/uxp-added/probe.svg');
        // The user filters as the admin's: at a launch, uBO overwrites them
        // with those, and its selfie with them, if they differ.
        await callUBO(bgWindow, 'saveUserFilters', STOP_FILTERS.join('\n'));

        // An update of urlhaus, the biggest list: compiled again, then all
        // lists reloaded, as uBO's updater does; a page opened a second in.
        from = Date.now();
        await callUBO(bgWindow, 'removeCompiledFilterList', 'urlhaus-1');
        reloading = callUBO(bgWindow, 'loadFilterLists');
        await sleep(1000);
        report.pageDuringUpdate = await testPage(win, server, '/probe.html', '/uxp-blocked/probe.svg');
        report.update = await reloading;
        report.update.durationMs = Date.now() - from;
        report.update.endedAt = Date.now();
        report.update.countsBefore = countsBefore;
        await sleep(3000);
        Object.assign(report.update, stallsBetween(from, Date.now()));
        report.update.countsAfter = listCounts(µb);

        // uBO's selfie save, a minute after each rebuild.
        from = Date.now();
        report.selfie = await callUBO(bgWindow, 'selfieManager.create');
        report.selfie.durationMs = Date.now() - from;
        // uBO lists what its cache holds in a registry it saves 3 s after
        // a write, and reads nothing it doesn't list: a relaunch of this
        // profile (boot --keep-profile) loads this selfie only after that.
        await sleep(5000);
        Object.assign(report.selfie, stallsBetween(from, Date.now()));

        // What uBO's data weighs in the profile, and what of its cache
        // storage.local holds: compiled lists and selfies are IndexedDB's
        // alone (cachestorage.js, fastCacheOnly()).
        report.storage = storageSizes();
        const keys = await storageLocalKeys(addonData.id);
        report.storage.derivedInStorageLocal = keys === null
            ? null
            : keys.filter(key => /^cache\/(compiled|selfie)\//.test(key));
    } catch (ex) {
        failure = String(ex);
    }
    server.stop();
    clearTimeout(stalls.timer);
    report.builtBy = consoleLines
        .filter(l => /Network filters built/.test(l.text))
        .map(l => l.text.replace(/^\[uBO\] loadFilterLists\(\) /, ''));
    // Every list compiled: on the first install, and urlhaus's update.
    report.compiledBy = compiledWhere(0).map(({ key, where }) => `${key} ${where}`);
    const compiledOnPage = report.compiledBy.filter(t => t.endsWith(' in a worker') === false);
    // Every compiled list and selfie written to IndexedDB (cachestorage.js,
    // setEntriesInWorker()).
    report.storedBy = consoleLines
        .filter(l => /idbStorage\(\) \S+ (not )?written in a worker/.test(l.text))
        .map(l => l.text.replace(/^\[uBO\] idbStorage\(\) /, ''));
    const storedOnPage = report.storedBy.filter(t => t.includes('not written'));
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const { firstInstall = {}, reload = {}, update = {}, selfie = {} } = report;
    const sameCounts = (after, before) => after !== undefined && JSON.stringify(after) === JSON.stringify(before);
    const added = report.pageWithAddedFilter;
    const checks = {
        // The first install's, the reload's, the one after the added
        // filter, the update's.
        builtInWorker: pass(report.builtBy.length === 4 && report.builtBy.every(t => t.includes('in a worker')), report.builtBy),
        compiledInWorker: pass(report.compiledBy.length !== 0 && compiledOnPage.length === 0, compiledOnPage),
        reloadCountsUnchanged: pass(sameCounts(reload.countsAfter, reload.countsBefore), reload.countsAfter),
        updateCountsUnchanged: pass(sameCounts(update.countsAfter, update.countsBefore), update.countsAfter),
        reloadNoFreeze: pass(reload.longestStallMs < 300, reload.longest),
        pageDuringReload: pass(passedWhileReloading(report.pageDuringReload, reload.endedAt), report.pageDuringReload),
        pageDuringUpdate: pass(passedWhileReloading(report.pageDuringUpdate, update.endedAt), report.pageDuringUpdate),
        filterAddedDuringReload: pass(added !== undefined && added.finished && added.okImage && added.adBlocked, added),
        selfieNoFreeze: pass(selfie.longestStallMs < 300, selfie.longest),
        storedInWorker: pass(report.storedBy.length !== 0 && storedOnPage.length === 0, storedOnPage),
        derivedOnlyInIndexedDB: pass(
            report.storage !== undefined && report.storage.derivedInStorageLocal !== null &&
                report.storage.derivedInStorageLocal.length === 0,
            report.storage && report.storage.derivedInStorageLocal
        ),
    };
    const brief = phase => phase && {
        durationMs: phase.durationMs || phase.readyAfterMs,
        longestStallMs: phase.longestStallMs,
        stallsOver100ms: phase.stallsOver100ms,
        longest: phase.longest,
    };
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        firstInstall: brief(firstInstall),
        reload: brief(reload),
        update: brief(update),
        selfie: brief(selfie),
        pageLoadMs: report.pageDuringReload && {
            duringReload: report.pageDuringReload.loadMs,
            duringUpdate: report.pageDuringUpdate && report.pageDuringUpdate.loadMs,
        },
        builtBy: report.builtBy,
        storage: report.storage,
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Compile: uBO's compiling off the main thread (µb.compileFiltersAsync(),
// the engine's worker) makes of each enabled list exactly what its own
// compiler on the background page makes of it (µb.compileFilters()), byte
// for byte, and what each costs the browser's main thread. The raw lists
// are the package's.

// A file of the add-on's package, as text.
const readPackageText = function(rel) {
    const channel = NetUtil.newChannel({
        uri: addonData.resourceURI.spec + rel,
        loadUsingSystemPrincipal: true,
    });
    const stream = typeof channel.open2 === 'function' ? channel.open2() : channel.open();
    try {
        return NetUtil.readInputStreamToString(stream, stream.available(), { charset: 'UTF-8' });
    } finally {
        stream.close();
    }
};

// Where two texts first differ: the offset, the line, each one's line.
const firstDifference = function(a, b) {
    let i = 0;
    while ( i < a.length && a.charCodeAt(i) === b.charCodeAt(i) ) { i += 1; }
    const start = a.lastIndexOf('\n', i - 1) + 1;
    let line = 1;
    for ( let j = a.indexOf('\n'); j !== -1 && j < start; j = a.indexOf('\n', j + 1) ) {
        line += 1;
    }
    const lineAt = s => {
        const end = s.indexOf('\n', start);
        return s.slice(start, end === -1 ? s.length : end).slice(0, 200);
    };
    return { offset: i, line, worker: lineAt(a), page: lineAt(b) };
};

const megabytes = s => Math.round(s.length / 10485.76) / 100;

// What uBO logged of where it compiled lists (compileFiltersAsync()), from
// the console's line `first` on: [ { key, where } ], where is 'in a worker'
// or 'on the page: <reason>'.
const compiledWhere = function(first) {
    const out = [];
    for ( const line of consoleLines.slice(first) ) {
        const match = /compileFiltersAsync\(\) (\S+) compiled (.+)$/.exec(line.text);
        if ( match !== null ) { out.push({ key: match[1], where: match[2] }); }
    }
    return out;
};

const runCompile = async function() {
    const report = { lists: {} };
    let failure = null;
    try {
        const { bgWindow } = await whenUBOReady();
        const page = Cu.waiveXrays(bgWindow);
        const µb = page.µBlock;
        // uBO's own selfie save, done now rather than in the middle.
        await callUBO(bgWindow, 'selfieManager.create');

        // The enabled lists the package holds.
        const lists = [];
        for ( const [ key, entry ] of Object.entries(plain(µb.availableFilterLists)) ) {
            if ( entry.off === true ) { continue; }
            const locals = [].concat(entry.contentURL || []).filter(url => /^[a-z]+:/i.test(url) === false);
            if ( locals.length === 0 ) { continue; }
            let raw;
            for ( const local of locals ) {
                try {
                    raw = readPackageText(local);
                    break;
                } catch {
                }
            }
            if ( raw === undefined ) {
                report.lists[key] = { notInPackage: locals.join(', ') };
                continue;
            }
            lists.push({ key, raw });
        }
        await sleep(3000);

        // All lists compiled off the main thread; then by uBO's compiler on
        // the page, each result compared with the other.
        const details = key => Cu.cloneInto({
            assetKey: key,
            trustedSource: µb.isTrustedList(key),
        }, page);
        startStallMonitor();
        const offThread = new Map();
        const firstLine = consoleLines.length;
        let from = Date.now();
        for ( const { key, raw } of lists ) {
            report.lists[key] = { rawMB: megabytes(raw) };
            const t0 = Date.now();
            offThread.set(key, await Promise.resolve(µb.compileFiltersAsync(raw, details(key))));
            report.lists[key].workerMs = Date.now() - t0;
        }
        report.compiledWhere = Object.fromEntries(
            compiledWhere(firstLine).map(({ key, where }) => [ key, where ])
        );
        report.worker = { durationMs: Date.now() - from, ...stallsBetween(from, Date.now()) };

        from = Date.now();
        for ( const { key, raw } of lists ) {
            const result = report.lists[key];
            const t0 = Date.now();
            const compiled = µb.compileFilters(raw, details(key));
            result.pageMs = Date.now() - t0;
            result.compiledMB = megabytes(compiled);
            const theirs = offThread.get(key);
            offThread.delete(key);
            result.identical = theirs === compiled;
            if ( result.identical === false ) {
                result.firstDifference = firstDifference(theirs, compiled);
            }
            await sleep(0);
        }
        report.page = { durationMs: Date.now() - from, ...stallsBetween(from, Date.now()) };
    } catch (ex) {
        failure = String(ex);
    }
    clearTimeout(stalls.timer);
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    const checked = Object.entries(report.lists).filter(([ , r ]) => r.notInPackage === undefined);
    const differing = checked.filter(([ , r ]) => r.identical !== true).map(([ key ]) => key);
    const { compiledWhere: where = {}, worker = {} } = report;
    const notInWorker = checked.filter(([ key ]) => where[key] !== 'in a worker')
        .map(([ key ]) => `${key}: ${where[key] || 'not logged'}`);
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks: {
            compiledInWorker: pass(checked.length !== 0 && notInWorker.length === 0, notInWorker),
            identicalToPage: pass(checked.length !== 0 && differing.length === 0, differing),
            workerNoFreeze: pass(worker.longestStallMs < 300, worker.longest),
        },
        worker: report.worker,
        page: report.page,
        lists: Object.fromEntries(Object.entries(report.lists).map(([ key, r ]) => [ key, r.notInPackage
            ? `not in the package: ${r.notInPackage}`
            : `raw ${r.rawMB} MB -> ${r.compiledMB} MB, worker ${r.workerMs} ms, page ${r.pageMs} ms`,
        ])),
    };
    if ( failure !== null ) {
        report.error = failure;
    }
    return report;
};

/******************************************************************************/

// Reset: the Settings pane's "Reset to default settings" (its confirm()
// answered): uBO clears its data and restarts the extension, which comes
// back with the default settings, its lists compiled and stored again. The
// cache storage's IndexedDB is emptied, not deleted: deleting it took UXP's
// quota usage below zero, where it wraps, every write failed as over quota
// and the browser crashed.

const RESET_SETTINGS = [ 'tooltipsDisabled', 'colorBlindFriendly', 'advancedUserEnabled' ];

const quotaUsageOf = principal => new Promise(resolve => {
    const qms = Cc['@mozilla.org/dom/quota-manager-service;1']
        .getService(Ci.nsIQuotaManagerService);
    qms.getUsageForPrincipal(principal, {
        onUsageResult: request => { resolve((request.result || request).usage); },
    }, true);
});

const runReset = async function() {
    const report = {};
    let failure = null;
    try {
        prefs.setCharPref('scenario', '');
        prefs.setBoolPref('keepConsoleLog', true);
        const { ext, bgWindow } = await whenUBOReady();
        const ubo = Cu.waiveXrays(bgWindow).µBlock;
        for ( const name of RESET_SETTINGS ) { ubo.changeUserSettings(name, true); }
        report.usageBefore = await quotaUsageOf(bgWindow.document.nodePrincipal);
        const page = await openTab(ext.getURL('dashboard.html#settings.html'));
        const first = consoleLines.length;
        Cu.waiveXrays(page.doc.defaultView).vAPI.messaging.send('dashboard', { what: 'resetUserData' });
        await waitFor(( ) => extension !== null && extension !== ext, 30000, 'the restarted runtime');
        const after = await whenUBOReady();
        // The lists the restarted uBO compiled, stored in the worker.
        await sleep(3000);
        report.settings = Object.fromEntries(RESET_SETTINGS.map(name =>
            [ name, after.µb.userSettings[name] ]
        ));
        report.usageAfter = await quotaUsageOf(after.bgWindow.document.nodePrincipal);
        const lines = consoleLines.slice(first);
        report.quotaErrors = lines.filter(l => l.text.includes('QuotaExceeded')).length;
        report.stored = lines.filter(l => /idbStorage\(\) cache\/compiled\/\S+ written/.test(l.text)).length;
        report.notStored = lines.filter(l => /idbStorage\(\) \S+ not written/.test(l.text))
            .map(l => l.text.slice(0, 120));
        report.ownErrors = ownErrors(lines);
        page.close();
    } catch (ex) {
        failure = String(ex);
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks: {
            defaults: pass(report.settings !== undefined &&
                Object.values(report.settings).every(v => v === false), report.settings),
            // A wrapped usage is near 2^64.
            usageSane: pass(report.usageAfter < 1e12, report.usageAfter),
            noQuotaErrors: pass(report.quotaErrors === 0, report.quotaErrors),
            storedAgain: pass(report.stored !== 0 && (report.notStored || []).length === 0, report.notStored),
            noErrors: pass(report.ownErrors !== undefined && report.ownErrors.length === 0, report.ownErrors),
        },
        usage: `${report.usageBefore} bytes before, ${report.usageAfter} after`,
    };
    if ( failure !== null ) {
        report.summary.error = failure;
    }
    return report;
};

/******************************************************************************/

const whenBrowserReady = async function() {
    const deadline = Date.now() + 60000;
    while ( Date.now() < deadline ) {
        let ready = false;
        try {
            const hiddenDoc = appShell.hiddenDOMWindow && appShell.hiddenDOMWindow.document;
            const win = Services.wm.getMostRecentWindow('navigator:browser');
            ready = hiddenDoc && hiddenDoc.readyState === 'complete' &&
                win && win.document.readyState === 'complete';
        } catch {
        }
        if ( ready ) { break; }
        await sleep(250);
    }
    await sleep(1000);
};

/******************************************************************************/

// Screen captures of this browser's windows, popups included (an arrow
// panel is a window of its own, which drawWindow() does not see): the
// launcher takes them (tools/uxp-capture.ps1). A process started from here
// would take the focus, and the browser would close its popups.
// Resolves with the PNG's path, or with why there is none.
const captureScreen = async function(name) {
    const done = outDir.clone();
    done.append(`${name}.captured`);
    if ( done.exists() ) { done.remove(false); }
    writeText(`${name}.capture-request`, String(Services.appinfo.processID));
    try {
        await waitFor(( ) => done.exists(), 30000, 'the capture');
    } catch {
        return 'no capture: the launcher did not answer';
    }
    const result = readBytes(done.path);
    const png = outDir.clone();
    png.append(name);
    if ( result === 'ok' ) { return png.path; }
    return result.startsWith('ok, ')
        ? `${png.path} (${result.slice(4)}: another window was over it)`
        : `no capture: ${result}`;
};

// A script of the tester's own (the launcher's --script=<file>), run with
// the harness's helpers: explorations which need no scenario of their own.
// It may return an object, its `summary` printed by the launcher.
const runScript = async function() {
    const text = decodeURIComponent(escape(readBytes(getPref('script', ''))));
    const body = new Function('h', `return (async ( ) => {\n${text}\n})();`);
    const report = {};
    const h = {
        Cc, Ci, Cu, Services, report, sleep, waitFor, plain, openTab,
        whenUBOReady, callBackground, callUBO, saveScreenshot, captureScreen,
        log, writeText, errorsSince, TestServer, getPref, readAnyPref,
        ownErrors: ( ) => ownErrors(consoleLines),
        consoleLines: ( ) => consoleLines.slice(),
        extension: ( ) => extension,
        outDir: ( ) => outDir.path,
    };
    try {
        Object.assign(report, await body(h) || {});
    } catch (ex) {
        report.scriptError = `${ex}\n${ex && ex.stack}`;
    }
    report.ownErrors = ownErrors(consoleLines);
    return report;
};

// Hardly any list selected: uBO is ready, and its engine worker done, before
// the browser has used its cryptography for anything (setUpCryptography() in
// Extension.jsm). Basilisk quit there, which the launcher reports as "exited".
const runFewLists = async function() {
    const report = {};
    let failure = null;
    try {
        const { µb } = await whenUBOReady();
        report.selected = plain(µb.selectedFilterLists);
        report.start = await Promise.race([
            µb.isReadyPromise.then(( ) => 'finished', ex => String(ex)),
            sleep(20000).then(( ) => 'not finished'),
        ]);
        await sleep(4000);
        report.filters = µb.staticNetFilteringEngine.getFilterCount();
    } catch (ex) {
        failure = String(ex);
    }
    const pass = (ok, value) => ok ? 'PASS' : `FAIL: ${JSON.stringify(value)}`;
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks: {
            onlyUserFilters: pass(
                JSON.stringify(report.selected) === JSON.stringify(SCENARIO_LISTS['few-lists']),
                report.selected
            ),
            started: pass(report.start === 'finished', report.start),
            filterInUse: pass(report.filters === 1, report.filters),
        },
        failure,
    };
    return report;
};

/******************************************************************************/

// JavaScript off (javascript.enabled): uBO starts and works all the same,
// web pages run no script (ScriptExemption in Extension.jsm).
const JS_OFF_HOST = 'uxp-js-off.test';
const JS_OFF_FILTERS = [
    `||${JS_OFF_HOST}^*/uxp-ad.svg`,
    `${JS_OFF_HOST}##.uxp-ad`,
    // uBO's own code, run in the page itself whether the page may or not.
    `${JS_OFF_HOST}##+js(set-constant, uxpScriptlet, true)`,
];

const jsOffRoutes = function(path) {
    if ( path === '/page.html' ) {
        return { type: 'text/html', body: `<!doctype html><html><head><title>off</title></head><body>
<p id="script">none</p><script>document.getElementById('script').textContent = 'ran';</script>
<div class="uxp-ad">ad</div><img id="ok" src="/ok.svg"><img id="ad" src="/uxp-ad.svg">
</body></html>` };
    }
    if ( path.endsWith('.svg') ) {
        return { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' };
    }
    return null;
};

const runJavaScriptOff = async function() {
    const report = {};
    const checks = {};
    let failure = null;
    const check = (name, ok, seen) => {
        checks[name] = ok ? 'PASS' : `FAIL: ${JSON.stringify(seen)}`;
    };
    const ssm = Services.scriptSecurityManager;
    const server = new TestServer(jsOffRoutes);
    server.start();
    const win = Services.wm.getMostRecentWindow('navigator:browser');
    const visit = async ( ) => {
        const page = await openTab(`http://${JS_OFF_HOST}:${server.port}/page.html`);
        const { doc } = page;
        const styleOf = node => doc.defaultView.getComputedStyle(node).display;
        await sleep(1500);
        const seen = {
            script: doc.getElementById('script').textContent,
            cosmetic: styleOf(doc.querySelector('.uxp-ad')),
            ok: doc.getElementById('ok').naturalWidth,
            ad: doc.getElementById('ad').naturalWidth,
            scriptlet: Cu.waiveXrays(doc.defaultView).uxpScriptlet === true,
        };
        page.close();
        return seen;
    };
    const filtered = seen => seen.cosmetic === 'none' && seen.ok === 8 && seen.ad === 0;
    try {
        await whenUBOReady();
        check('noPolicyWithJavaScript', ssm.domainPolicyActive === false, 'a domain policy is active');

        // What an older version left where its scripts were files.
        const oldFiles = Services.dirsvc.get('ProfLD', Ci.nsIFile);
        oldFiles.append('ublock-uxp-page-scripts');
        oldFiles.create(Ci.nsIFile.DIRECTORY_TYPE, 0o700);
        const oldFile = oldFiles.clone();
        oldFile.append('1.js');
        oldFile.create(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);

        Services.prefs.setBoolPref('javascript.enabled', false);
        // As the browser starting: a new runtime, a new background page.
        extension.reload();
        const { ext, bgWindow } = await whenUBOReady();
        check('starts', true);
        check('oldFilesRemoved', oldFiles.exists() === false, oldFiles.path);

        report.off = await visit();
        check('pageWithoutScripts', report.off.script === 'none', report.off);
        check('filtersWithoutScripts', filtered(report.off), report.off);

        const lists = await openTab(ext.getURL('3p-filters.html'));
        report.lists = await waitFor(
            ( ) => lists.doc.querySelectorAll('.listEntry[data-key]').length,
            15000, 'the filter lists'
        ).catch(ex => String(ex));
        lists.close();
        check('dashboard', report.lists > 0, report.lists);

        openPopupOf(win);
        report.popup = await popupLoaded(win).then(( ) => 'loaded', ex => String(ex));
        check('popup', report.popup === 'loaded', report.popup);
        const panel = panelOf(findPopupBrowser(win));
        if ( panel !== null ) { panel.hidePopup(); }

        // On again: all as before, uBO still the one which started.
        Services.prefs.setBoolPref('javascript.enabled', true);
        report.on = await visit();
        check('onAgain', report.on.script === 'ran' && report.on.scriptlet && filtered(report.on) &&
            ssm.domainPolicyActive === false && ext.background.window === bgWindow, report.on);

        // Someone else's policy is left alone.
        const others = ssm.activateDomainPolicy();
        Services.prefs.setBoolPref('javascript.enabled', false);
        Services.prefs.setBoolPref('javascript.enabled', true);
        check('othersPolicyKept', ssm.domainPolicyActive, 'deactivated');
        others.deactivate();
    } catch (ex) {
        failure = `${ex}\n${ex && ex.stack}`;
    } finally {
        Services.prefs.clearUserPref('javascript.enabled');
        server.stop();
    }
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        failure,
        ownErrors: ownErrors(consoleLines),
    };
    return report;
};

/******************************************************************************/

// The first place of Pale Moon's toolbar button (PaleMoonButton.place() in
// api-ui.js): on a toolbar which the user sees. Each case is a new window,
// which takes its toolbars from what the profile holds of them. And the size
// of its icon, which goes by its toolbar's `iconsize`.
//
// Toolbars which the user made are made anew in each window, from what is
// saved on the <toolbarset>: the button's place on one is kept there. The
// profile comes with one, which the first window has to have: were a window
// looked into before it has loaded, it would have none.
const LEGACY_BUTTON_ID = 'uBlock0-legacy-button';

const buttonIconSizes = async function(doc, id) {
    const button = doc.getElementById(id);
    const bar = button.closest('toolbar');
    const icon = doc.getAnonymousElementByAttribute(button, 'class', 'toolbarbutton-icon');
    const before = bar.getAttribute('iconsize');
    const sizeAt = async iconsize => {
        bar.setAttribute('iconsize', iconsize);
        await sleep(200);
        const { width, height } = icon.getBoundingClientRect();
        return `${width}x${height}`;
    };
    const sizes = {
        asInstalled: await sizeAt(before),
        large: await sizeAt('large'),
        small: await sizeAt('small'),
    };
    bar.setAttribute('iconsize', before);
    return sizes;
};

const runButtonPlace = async function() {
    const app = `${Services.appinfo.name} ${Services.appinfo.version}`;
    if ( Services.appinfo.name === 'Basilisk' ) {
        return { summary: { app, skipped: 'CustomizableUI places the button there' } };
    }
    const report = { cases: {} };
    const checks = {};
    const id = 'ublock-uxp-button';
    let failure = null;
    try {
        await whenUBOReady();
        const win = Services.wm.getMostRecentWindow('navigator:browser');
        const doc = win.document;
        const barOf = barId => doc.getElementById(barId);
        const bars = [ 'nav-bar', 'toolbar-menubar', 'PersonalToolbar', 'TabsToolbar' ];
        const attributes = [ 'collapsed', 'autohide', 'currentset' ];
        const before = bars.map(barId => attributes.map(name => barOf(barId).getAttribute(name)));
        const set = (barId, name, value) => {
            barOf(barId).setAttribute(name, value);
            doc.persist(barId, name);
        };
        const withoutOurs = value => value.split(',').filter(item => item !== id).join();
        const toolbarset = barOf('navigator-toolbox').toolbarset;
        const setCustom = items => {
            if ( items === null ) {
                toolbarset.removeAttribute('toolbar1');
            } else {
                toolbarset.setAttribute('toolbar1', `Uxp Test|collapsed-false|${items}`);
            }
            doc.persist(toolbarset.id, 'toolbar1');
        };
        const inNewWindow = async ( ) => {
            const other = win.OpenBrowserWindow();
            await waitFor(( ) => other.document.readyState === 'complete' && other.gBrowser, 15000, 'a window');
            await sleep(1500);
            const button = other.document.getElementById(id);
            const bar = button !== null ? button.parentNode : null;
            const seen = {
                bar: bar !== null ? bar.id : null,
                width: button !== null ? Math.round(button.getBoundingClientRect().width) : 0,
                previous: button !== null && button.previousElementSibling !== null
                    ? button.previousElementSibling.id
                    : null,
                last: bar !== null && bar.lastElementChild === button,
                currentset: bar !== null ? bar.getAttribute('currentset') : null,
                customBars: other.document.querySelectorAll('toolbar[customindex]').length,
                saved: other.document.getElementById(toolbarset.id).getAttribute('toolbar1'),
            };
            other.close();
            return seen;
        };
        // `changes`: [ toolbar, attribute, value ].
        const firstRun = async (name, changes, ok) => {
            bars.forEach((barId, i) => {
                attributes.forEach((attribute, j) => { set(barId, attribute, before[i][j]); });
                set(barId, 'currentset', withoutOurs(barOf(barId).getAttribute('currentset')));
            });
            for ( const change of changes ) { set(...change); }
            Services.prefs.clearUserPref('extensions.ublock-uxp.toolbarButtonPlaced');
            const seen = await inNewWindow();
            report.cases[name] = seen;
            checks[name] = seen.width !== 0 && ok(seen) ? 'PASS' : `FAIL: ${JSON.stringify(seen)}`;
        };
        const navBarHidden = [ 'nav-bar', 'collapsed', 'true' ];
        const menuBarShown = [ 'toolbar-menubar', 'autohide', 'false' ];
        const items = withoutOurs(barOf('nav-bar').getAttribute('currentset') || barOf('nav-bar').currentSet);
        const withLegacy = items.replace(',', `,${LEGACY_BUTTON_ID},`);

        const sizes = await buttonIconSizes(doc, id);
        report.iconSizes = sizes;
        checks.iconSizes = sizes.asInstalled === '16x16' && sizes.large === '24x24' && sizes.small === '16x16'
            ? 'PASS'
            : `FAIL: ${JSON.stringify(sizes)}`;
        // The one which the profile comes with (see uxp-test.mjs), in the
        // window which loaded as the add-on started.
        const customId = '__customToolbar_Uxp_Test';
        const check = (name, seen, ok) => {
            report.cases[name] = seen;
            checks[name] = ok ? 'PASS' : `FAIL: ${JSON.stringify(seen)}`;
        };
        const atStart = barOf(customId);
        check('customBarAtStart', {
            items: atStart !== null ? atStart.currentSet : null,
            saved: toolbarset.getAttribute('toolbar1'),
        }, atStart !== null && atStart.currentSet === 'print-button,history-button');
        setCustom(null);
        await firstRun('navigationBar', [], seen => seen.bar === 'nav-bar' && seen.last);
        await firstRun('navigationBarHidden', [ navBarHidden ],
            seen => seen.bar !== 'nav-bar' && seen.bar !== 'toolbar-menubar');
        // The place stays, for the next window.
        report.cases.nextWindow = await inNewWindow();
        checks.nextWindow = report.cases.nextWindow.bar === report.cases.navigationBarHidden.bar &&
            report.cases.nextWindow.width !== 0 ? 'PASS' : `FAIL: ${JSON.stringify(report.cases.nextWindow)}`;
        await firstRun('onlyMenuBarShown', [ navBarHidden, menuBarShown ],
            seen => seen.bar === 'toolbar-menubar');
        await firstRun('besideLegacy', [ [ 'nav-bar', 'currentset', withLegacy ] ],
            seen => seen.bar === 'nav-bar' && seen.previous === items.split(',')[0] &&
                seen.currentset.includes(`${LEGACY_BUTTON_ID},${id},`));
        await firstRun('besideLegacyOnMenuBar', [
            menuBarShown,
            [ 'toolbar-menubar', 'currentset', `menubar-items,${LEGACY_BUTTON_ID}` ],
        ], seen => seen.bar === 'toolbar-menubar');
        await firstRun('legacyOnHiddenBar', [
            navBarHidden,
            [ 'nav-bar', 'currentset', withLegacy ],
        ], seen => seen.bar !== 'nav-bar');

        const customItems = `print-button,${LEGACY_BUTTON_ID},history-button`;
        const customItemsWithOurs = `print-button,${LEGACY_BUTTON_ID},${id},history-button`;
        setCustom(customItems);
        await firstRun('besideLegacyOnCustomBar', [], seen => seen.bar === customId &&
            seen.previous === 'print-button' &&
            seen.saved === `Uxp Test|collapsed-false|${customItemsWithOurs}`);
        let seen = await inNewWindow();
        check('customBarNextWindow', seen, seen.bar === customId && seen.width !== 0);
        // As 1.78.2 left it: saved where Pale Moon does not look.
        const store = Cc['@mozilla.org/xul/xulstore;1'].getService(Ci.nsIXULStore);
        setCustom(customItems);
        store.setValue(doc.documentURI, customId, 'currentset', customItemsWithOurs);
        seen = await inNewWindow();
        check('customBarRecovered', seen, seen.bar === customId &&
            seen.saved === `Uxp Test|collapsed-false|${customItemsWithOurs}`);
        // Then taken off by the user: it stays off.
        setCustom(customItems);
        seen = await inNewWindow();
        check('customBarTakenOff', seen, seen.bar === null && seen.customBars === 1);
        setCustom(null);
    } catch (ex) {
        failure = `${ex}\n${ex && ex.stack}`;
    }
    report.summary = { app, checks, cases: report.cases, failure, ownErrors: ownErrors(consoleLines) };
    return report;
};

/******************************************************************************/

// Steps of uBO's startup which fail (startupStep() in start.js): uBO blocks all
// the same, and keeps the user's lists. Its background page is started again
// for each, with the browser API failing the way it would.
const START_HOST = 'uxp-start.test';
// One the default lists block.
const START_AD_HOST = 'ad.doubleclick.net';

const startRoutes = function(path) {
    switch ( path ) {
    case '/page.html':
        return { type: 'text/html', body: '<!doctype html><html><head><title>start</title></head><body></body></html>' };
    case '/list.txt':
        return { type: 'text/plain', body: `! Title: Imported\n||${START_HOST}^*/uxp-imported/\n` };
    case '/image.svg':
    case '/uxp-imported/image.svg':
        return { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' };
    }
    return null;
};

// Browser windows as they are early in their loading: their `gBrowser` is
// there, their tabs aren't. The style sheet which gives the element its
// binding is overruled in the windows opened until `stop()`.
const windowsWithoutTabs = function() {
    const sheets = Cc['@mozilla.org/content/style-sheet-service;1']
        .getService(Ci.nsIStyleSheetService);
    const sheet = Services.io.newURI(`data:text/css,${encodeURIComponent(
        'tabbrowser:not([uxp-built]) { -moz-binding: none !important }'
    )}`, null, null);
    // Gives a window its tabs, or keeps those it has.
    const build = win => {
        win.gBrowser.setAttribute('uxp-built', 'true');
        win.gBrowser.getBoundingClientRect();
    };
    for ( const win of browserWindows() ) { build(win); }
    sheets.loadAndRegisterSheet(sheet, sheets.AGENT_SHEET);
    return {
        build,
        // `onLoading` is called while the window loads.
        async open(onLoading = ( ) => {}) {
            const win = Services.wm.getMostRecentWindow('navigator:browser').OpenBrowserWindow();
            let loading = false;
            const onContent = ( ) => {
                if ( loading || !win.gBrowser ) { return; }
                loading = true;
                onLoading(win);
            };
            win.addEventListener('DOMContentLoaded', onContent, true);
            await waitFor(( ) => loading && win.document.readyState === 'complete', 20000, 'the new window');
            win.removeEventListener('DOMContentLoaded', onContent, true);
            return win;
        },
        async close(win) {
            win.close();
            await waitFor(( ) => Array.from(browserWindows()).includes(win) === false, 10000, 'the window to close');
        },
        stop() { sheets.unregisterSheet(sheet, sheets.AGENT_SHEET); },
    };
};

const runStartFailures = async function() {
    const report = {};
    const checks = {};
    let failure = null;
    const check = (name, ok, seen) => {
        checks[name] = ok ? 'PASS' : `FAIL: ${JSON.stringify(seen)}`;
    };
    const server = new TestServer(startRoutes);
    server.start();
    Services.prefs.setBoolPref('network.stricttransportsecurity.preloadlist', false);
    const urlOf = (host, path) => `http://${host}:${server.port}${path}`;
    const importedList = urlOf(START_HOST, '/list.txt');
    const userLists = [ 'easylist', importedList, 'user-filters' ];
    const same = (a, b) => JSON.stringify(Array.from(a).sort()) === JSON.stringify(Array.from(b).sort());
    try {
        const { ext } = await whenUBOReady();
        const storage = ext.coreAPIs.build().storage.local;
        const read = storage.get.fn;
        // Its API is made anew for each page.
        const tabsModule = ext.apiModules.find(module => {
            const { tabs } = module.build();
            return tabs !== undefined && tabs.query !== undefined;
        });
        const buildTabs = tabsModule.build;
        let queryFails = false;
        tabsModule.build = function(...args) {
            const tree = buildTabs.apply(this, args);
            const query = tree.tabs.query.fn;
            tree.tabs.query.fn = async (context, info) => {
                if ( queryFails && info.discarded === false ) { throw new Error('planted: tabs'); }
                return query(context, info);
            };
            return tree;
        };
        // What the user's storage holds, whatever uBO is told.
        const saved = async key => (await read(null, key))[key];
        const ubo = ( ) => Cu.waiveXrays(ext.background.window).µBlock;
        // Starts uBO again, with `failing` for the keys it can't read.
        const start = async ({ failing = ( ) => false, noTabs = false } = {}) => {
            queryFails = noTabs;
            storage.get.fn = async (context, keys) => {
                if ( failing(JSON.stringify(keys)) ) { throw new Error('planted: storage'); }
                return read(context, keys);
            };
            ext.background.stop();
            ext.startBackground();
            const page = await openTab(urlOf(START_HOST, '/page.html'));
            const { µb } = await whenUBOReady();
            const seen = {
                ready: µb.supportStats.allReadyAfter,
                errors: Object.keys(plain(µb.supportStats.startupErrors || {})),
                lists: plain(µb.selectedFilterLists),
                saved: await saved('selectedFilterLists'),
                savedImported: await saved('importedLists'),
                image: await pageLoadsImage(page.doc, urlOf(START_HOST, '/image.svg')),
                ad: await pageLoadsImage(page.doc, urlOf(START_AD_HOST, '/image.svg')),
                importedAd: await pageLoadsImage(page.doc, urlOf(START_HOST, '/uxp-imported/image.svg')),
            };
            page.close();
            return seen;
        };
        const blocks = seen => seen.image === 'loaded' && seen.ad === 'error';
        const keptSaved = seen => same(seen.saved, userLists) && same(seen.savedImported, [ importedList ]);

        // The user's lists, an imported one included, and the engine saved.
        const select = async ( ) => {
            const page = Cu.waiveXrays(ext.background.window);
            ubo().applyFilterListSelection(Cu.cloneInto({
                toSelect: [ 'easylist', 'user-filters' ],
                toImport: importedList,
            }, page));
            await ubo().loadFilterLists();
        };
        await select();
        await ubo().selfieManager.create();
        // Written by a worker, which goes with the background page.
        await sleep(3000);

        const normal = report.normal = await start();
        check('normal', blocks(normal) && normal.importedAd === 'error' && keptSaved(normal) &&
            same(normal.lists, userLists) && normal.errors.length === 0 &&
            normal.ready.includes('selfie'), normal);

        const selection = report.selection = await start({
            failing: keys => keys === '"selectedFilterLists"',
        });
        check('selectionUnread', blocks(selection) && selection.importedAd === 'error' &&
            keptSaved(selection) && same(selection.lists, userLists) &&
            same(selection.errors, [ 'saved settings' ]), selection);

        const tabs = report.tabs = await start({ noTabs: true });
        check('tabsUnknown', blocks(tabs) && tabs.importedAd === 'error' &&
            keptSaved(tabs) && same(tabs.errors, [ 'open tabs' ]), tabs);

        // Beside a browser window which has no tabs yet, uBO starts as if
        // that window weren't there (issue 6).
        const windows = windowsWithoutTabs();
        const early = await windows.open();
        const beside = report.beside = await start();
        beside.windowTabs = typeof early.gBrowser.tabs;
        await windows.close(early);
        check('besideLoadingWindow', beside.windowTabs === 'undefined' && blocks(beside) &&
            beside.importedAd === 'error' && keptSaved(beside) &&
            beside.errors.length === 0 && beside.ready.includes('selfie'), beside);

        // The tabs' tracker, started while a window loads, takes it up once
        // it has loaded.
        const taken = report.taken = {};
        const tracker = new ext.tabTracker.constructor(ext);
        const before = openTabs().length;
        const late = await windows.open(win => {
            taken.windowTabs = typeof win.gBrowser.tabs;
            try {
                tracker.start();
                taken.tabs = tracker.query(null, {}).length - before;
            } catch (ex) {
                taken.error = String(ex);
            }
            taken.attached = tracker.windows.has(win);
            windows.build(win);
        });
        windows.stop();
        await sleep(500);
        taken.attachedAfter = tracker.windows.has(late);
        taken.byUBO = ext.tabTracker.windows.has(late);
        try {
            taken.tabsAfter = tracker.query(null, {}).length - before;
            tracker.stop();
        } catch (ex) {
            taken.errorAfter = String(ex);
        }
        await windows.close(late);
        check('loadingWindowTakenUp', taken.windowTabs === 'undefined' &&
            taken.error === undefined && taken.tabs === 0 && taken.attached === false &&
            taken.attachedAfter && taken.tabsAfter === 1 && taken.byUBO, taken);

        const settings = report.settings = await start({
            failing: keys => keys.includes('advancedUserEnabled'),
        });
        // As its Filter lists pane does: the lists are gone through again.
        await ubo().getAvailableLists();
        settings.savedAfter = await saved('selectedFilterLists');
        check('settingsUnread', blocks(settings) && keptSaved(settings) &&
            same(settings.savedAfter, userLists) &&
            same(settings.errors, [ 'saved settings' ]), settings);

        // Nothing can be read, no engine saved: the default lists, for this
        // session only, no engine saved from them.
        await ubo().selfieManager.destroy();
        await sleep(500);
        const storageFails = report.storage = await start({ failing: ( ) => true });
        await ubo().selfieManager.create();
        await sleep(3000);
        check('storageUnread', blocks(storageFails) && keptSaved(storageFails) &&
            storageFails.lists.length > 5 && storageFails.ready.includes('selfie') === false &&
            storageFails.errors.includes('saved rules') &&
            storageFails.errors.includes('saved settings'), storageFails);

        const after = report.after = await start();
        check('normalAfter', blocks(after) && after.importedAd === 'error' && keptSaved(after) &&
            same(after.lists, userLists) && after.errors.length === 0 &&
            after.ready.includes('selfie') === false, after);

        const pane = await openTab(ext.getURL('3p-filters.html'));
        const entries = ( ) => pane.doc.querySelectorAll('.listEntry[data-key]').length;
        report.pane = {
            entries: await waitFor(entries, 10000, 'the lists').catch(( ) => 0),
            unsaved: Cu.waiveXrays(pane.doc.defaultView).hasUnsavedData(),
        };
        check('pane', report.pane.entries > 5 && report.pane.unsaved === false, report.pane);
        pane.close();

        // The user's own choice is saved, whatever could not be read before.
        await start({ failing: keys => keys === '"selectedFilterLists"' });
        ubo().applyFilterListSelection(Cu.cloneInto(
            { toSelect: [ 'user-filters' ] }, Cu.waiveXrays(ext.background.window)
        ));
        await sleep(500);
        report.chosen = await saved('selectedFilterLists');
        check('userChoiceSaved', same(report.chosen, [ 'user-filters' ]), report.chosen);
    } catch (ex) {
        failure = String(ex);
    } finally {
        server.stop();
    }
    report.summary = {
        app: `${Services.appinfo.name} ${Services.appinfo.version}`,
        checks,
        failure,
    };
    return report;
};

/******************************************************************************/

const scenarios = {
    script: runScript,
    probe: runProbes,
    boot: runBoot,
    network: runNetwork,
    cosmetic: runCosmetic,
    ui: runUI,
    popup: runPopup,
    filtering: runFiltering,
    guards: runGuards,
    uninstall: ( ) => runUninstall(false),
    'uninstall-disabled': ( ) => runUninstall(true),
    update: runUpdate,
    'stop-busy': runStopBusy,
    pages: runPages,
    dashboard: runDashboard,
    legacy: runLegacy,
    upgrade: runUpgrade,
    stalls: runStalls,
    compile: runCompile,
    reset: runReset,
    'few-lists': runFewLists,
    'start-failures': runStartFailures,
    'js-off': runJavaScriptOff,
    'button-place': runButtonPlace,
};

// Filters and user settings given to uBO through managed storage.
const SCENARIO_FILTERS = {
    network: NETWORK_FILTERS,
    cosmetic: COSMETIC_FILTERS,
    ui: UI_FILTERS,
    filtering: FILTERING_FILTERS,
    guards: GUARDS_FILTERS,
    'stop-busy': STOP_FILTERS,
    upgrade: STOP_FILTERS,
    legacy: STOP_FILTERS,
    // Its pages opened while uBO reloads (testPage()).
    stalls: STOP_FILTERS,
    'few-lists': [ '||few-lists.test^' ],
    'js-off': JS_OFF_FILTERS,
};
// The lists selected, where not the default ones.
const SCENARIO_LISTS = {
    'few-lists': [ 'user-filters' ],
};
const SCENARIO_USER_SETTINGS = {
    // Its filters include a trusted scriptlet. No updater: on a new profile,
    // it reloads the filter lists ~40 s in, in the middle of the checks or
    // as the browser quits.
    cosmetic: [ [ 'userFiltersTrusted', 'true' ], [ 'autoUpdate', 'false' ] ],
    filtering: FILTERING_USER_SETTINGS,
    // Its own update phase only: uBO's updater would overlap the others.
    stalls: [ [ 'autoUpdate', 'false' ] ],
    compile: [ [ 'autoUpdate', 'false' ] ],
    'few-lists': [ [ 'autoUpdate', 'false' ] ],
    'start-failures': [ [ 'autoUpdate', 'false' ] ],
    'js-off': [ [ 'autoUpdate', 'false' ] ],
};

// Test pages served under a name of their own (network.dns.localDomains).
const SCENARIO_HOSTS = {
    cosmetic: `${COSMETIC_HOST},${FRAMED_HOST},${TRUSTED_HOST},${STYLED_HOST}`,
    filtering: `${FILTERING_HOST},${SCRIPTS_HOST}`,
    guards: [
        GUARDS_HOST, GUARDS_OTHER_HOST, GUARDS_API_HOST, GUARDS_AD_HOST, GUARDS_SCRIPT_HOST,
        GUARDS_POPUP_HOST, GUARDS_LATE_HOST, GUARDS_IDN_HOST,
    ].join(),
    'stop-busy': STOP_HOST,
    upgrade: STOP_HOST,
    legacy: STOP_HOST,
    stalls: STOP_HOST,
    'start-failures': [ START_HOST, START_AD_HOST ].join(),
    'js-off': JS_OFF_HOST,
};

const runScenario = async function(name) {
    const started = Date.now();
    // Read now: the uninstall scenario removes uBO's prefs, these included.
    const linger = getPref('lingerSeconds', 0);
    const autoQuit = getPref('autoQuit', false);
    // Longer for scripts which visit many pages.
    const timeout = getPref('scenarioSeconds', 0) * 1000 || SCENARIO_TIMEOUT;
    log(`scenario "${name}": waiting for the browser window`);
    await whenBrowserReady();
    log(`scenario "${name}": running`);
    let result;
    try {
        result = await Promise.race([
            scenarios[name](),
            sleep(timeout).then(( ) => {
                throw new Error(`timed out after ${timeout} ms`);
            }),
        ]);
    } catch (ex) {
        result = { error: String(ex), stack: ex && ex.stack };
    }
    result.elapsedMs = Date.now() - started;
    // Keep the browser open a while longer, e.g. to let uBO write its
    // selfie (53 s after boot) before quitting.
    if ( linger > 0 ) {
        log(`scenario "${name}": lingering ${linger} s`);
        await sleep(linger * 1000);
    }
    writeText(`${name}.json`, JSON.stringify(result, null, 2));
    writeText('done', name);
    log(`scenario "${name}": done`);
    if ( autoQuit ) {
        Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
    }
};

/******************************************************************************/

const start = function(data, reason) {
    addonData = data;
    outDir = Services.dirsvc.get('ProfD', Ci.nsIFile);
    outDir.append('uxp-test');
    if ( outDir.exists() === false ) {
        outDir.create(Ci.nsIFile.DIRECTORY_TYPE, 0o755);
    }
    // A scenario that re-enables the add-on (stop-busy) keeps the log of the
    // instance it replaces.
    if ( getPref('keepConsoleLog', false) === false ) {
        writeText('console.log', '');
        record('harness', '--- console messages logged before the add-on started ---');
        for ( const message of Services.console.getMessageArray() || [] ) {
            recordConsoleMessage(message, false);
        }
        record('harness', '--- end of earlier messages ---');
    }
    Services.console.registerListener(consoleListener);
    Services.obs.addObserver(consoleAPIObserver, 'console-api-log-event', false);
    log(`started: ${data.id} ${data.version} (reason ${reason})`);

    const scenario = getPref('scenario', '');
    if ( scenario === '' ) { return; }
    if ( Object.hasOwn(scenarios, scenario) === false ) {
        log(`unknown scenario "${scenario}"`);
        return;
    }
    // Prefs for one-off experiments, from the launcher's environment:
    // UXP_TEST_PREFS='{"name": value, ...}'
    const env = Cc['@mozilla.org/process/environment;1'].getService(Ci.nsIEnvironment);
    if ( env.exists('UXP_TEST_PREFS') ) {
        for ( const [ name, value ] of Object.entries(JSON.parse(env.get('UXP_TEST_PREFS'))) ) {
            if ( typeof value === 'boolean' ) {
                Services.prefs.setBoolPref(name, value);
            } else if ( typeof value === 'number' ) {
                Services.prefs.setIntPref(name, value);
            } else {
                Services.prefs.setCharPref(name, String(value));
            }
            log(`experiment pref: ${name} = ${value}`);
        }
    }
    // Test runs get uBO's own diagnostics (ubolog) through an admin setting,
    // and their filters that way.
    if ( Services.prefs.prefHasUserValue(PREF_MANAGED_STORAGE) === false ) {
        const managed = { advancedSettings: [ [ 'consoleLogLevel', 'info' ] ] };
        // More of them for a whole run, e.g. the uxp* ones turned off:
        // advancedSettings='[["uxpFastMessages","false"]]'.
        const more = JSON.parse(getPref('advancedSettings', '[]'));
        for ( const entry of more ) {
            managed.advancedSettings.push(entry);
            log(`advanced setting: ${entry.join(' ')}`);
        }
        if ( SCENARIO_FILTERS[scenario] !== undefined ) {
            managed.toOverwrite = { filters: SCENARIO_FILTERS[scenario] };
        }
        if ( SCENARIO_LISTS[scenario] !== undefined ) {
            managed.adminSettings = { selectedFilterLists: SCENARIO_LISTS[scenario] };
        }
        if ( SCENARIO_USER_SETTINGS[scenario] !== undefined ) {
            managed.userSettings = SCENARIO_USER_SETTINGS[scenario];
        }
        // As UTF-8: filters may be for international site names.
        const text = Cc['@mozilla.org/supports-string;1'].createInstance(Ci.nsISupportsString);
        text.data = JSON.stringify(managed);
        Services.prefs.setComplexValue(PREF_MANAGED_STORAGE, Ci.nsISupportsString, text);
    }
    if ( scenario === 'network' || scenario === 'guards' ) {
        // Let the test page's window.open() through the popup blocker.
        Services.prefs.setBoolPref('dom.disable_open_during_load', false);
    }
    if ( SCENARIO_HOSTS[scenario] !== undefined ) {
        Services.prefs.setCharPref('network.dns.localDomains', SCENARIO_HOSTS[scenario]);
    }
    // From now on, before uBO starts.
    if ( scenario === 'stalls' ) {
        startStallMonitor();
    }
    runScenario(scenario);
};

// The runtime's Extension object, from bootstrap.js.
const attach = function(ext) {
    extension = ext;
};

const stop = function() {
    extension = null;
    destroyHost();
    Services.obs.removeObserver(consoleAPIObserver, 'console-api-log-event');
    Services.console.unregisterListener(consoleListener);
};

return { start, attach, stop };

})();
