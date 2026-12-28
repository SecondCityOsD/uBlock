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

// The extension itself: identity, moz-extension:// origin, permissions,
// locales, background page, and the contexts into which the `browser` API
// is injected -- extension pages here, content scripts in api-content.js.
//
// UXP still ships Firefox 52's substituting moz-extension: protocol handler
// and its JS AddonPolicyService. Registering the same callbacks Firefox's
// own WebExtensions runtime registered gives extension pages the genuine
// moz-extension://<uuid>/ origin and extension principal, so upstream uBO
// runs its Firefox code paths.
//
// context.js and api-*.js are loaded into this module's global, the way
// Firefox loaded its ext-*.js scripts: one compartment for the whole
// runtime, no cross-compartment calls between its parts.

/* global URL, Context, EventManager, PageValue, injectAPI, createCoreAPIs,
          forgetCoreData, PREF_MANAGED_STORAGE, createTabsAPIs,
          createWebRequestAPIs, createContentAPIs, createUIAPIs,
          forgetBrowserUI, createNetworkAPIs, createOtherBlockersNotice */
/* exported EXPORTED_SYMBOLS, Extension, dispatchSoon, hasTabs,
            browserWindows, recentBrowserWindow */

'use strict';

var EXPORTED_SYMBOLS = [ 'Extension' ];

// `var`: shared with the scripts loaded below.
var { classes: Cc, interfaces: Ci, utils: Cu, results: Cr } = Components;
var { Services } = Cu.import('resource://gre/modules/Services.jsm', {});
var { XPCOMUtils } = Cu.import('resource://gre/modules/XPCOMUtils.jsm', {});
var { NetUtil } = Cu.import('resource://gre/modules/NetUtil.jsm', {});
var { setTimeout, clearTimeout } = Cu.import('resource://gre/modules/Timer.jsm', {});

// Every name the runtime gives the browser starts with this: prefs, element
// IDs, CSS properties, contract IDs (the chrome package too: make-uxp.mjs).
// Not legacy uBO's `ublock0`: 1.16 may be installed beside the fork, and its
// uninstall deletes the whole `extensions.ublock0.` branch.
var NAME_PREFIX = 'ublock-uxp';
// The runtime's prefs, all under this branch, the admin's managed storage
// (PREF_MANAGED_STORAGE, api-core.js) among them.
var PREF_BRANCH = `extensions.${NAME_PREFIX}.`;

Cu.importGlobalProperties([ 'Blob', 'URL', 'indexedDB' ]);

{
    const base = __URI__.slice(0, __URI__.lastIndexOf('/') + 1);
    const scripts = [
        'context.js',
        'api-core.js',
        'api-tabs.js',
        'api-webrequest.js',
        'api-content.js',
        'api-ui.js',
        'api-network.js',
        'other-blockers.js',
    ];
    for ( const script of scripts ) {
        Services.scriptloader.loadSubScript(`${base}${script}`, this, 'UTF-8');
    }
}

/******************************************************************************/

const PREF_UUID = `${PREF_BRANCH}uuid`;
const XUL_NS = 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';
const RTL_LANGUAGES = new Set([ 'ar', 'ckb', 'dv', 'fa', 'he', 'ps', 'sd', 'ug', 'ur', 'yi' ]);

const appShell = Cc['@mozilla.org/appshell/appShellService;1']
    .getService(Ci.nsIAppShellService);

/******************************************************************************/

// Run `fn` as a separate task, the way messages between extension contexts
// are delivered in Firefox. A task still queued when the runtime stops is
// dropped (Extension.shutdown()): it would run in a stopped runtime, this
// module's globals maybe already wiped by Cu.unload() (bootstrap.js). The
// task reads only its own closure to know. Each runtime has its own
// `tasks` (see Extension's constructor): runtime.reload() starts the next
// one in this same module, whose tasks must run.
let tasks = { running: true };

var dispatch = function(fn) {
    const queue = tasks;
    Services.tm.mainThread.dispatch(( ) => {
        if ( queue.running ) { fn(); }
    }, Ci.nsIThread.DISPATCH_NORMAL);
};

// Run `fn` once the script running now is done, before the main thread's
// next task: a microtask. UXP has one process, and its main thread's queue is
// first in, first out; the HTML parser works through a page in slices of up
// to 360 ms, each queued again behind what waits, so a task may wait for
// several of them while a page loads. For messages to and from content
// scripts, and what uBO does to a page when one asks.
var dispatchSoon = function(fn) {
    const queue = tasks;
    Promise.resolve().then(( ) => {
        if ( queue.running === false ) { return; }
        try {
            fn();
        } catch (ex) {
            Cu.reportError(ex);
        }
    });
};

// Whether a browser window has its tabs. One still loading counts as no
// window yet, and is not asked: reading its `gBrowser` makes the browser
// build its toolbars there and then, before their saved attributes are on
// them, and Pale Moon's custom toolbars, made from those, are missing from
// the window for good. It may also have its `gBrowser`, the element, before
// the binding which gives it the rest.
var hasTabs = win => {
    const { document } = win;
    return document !== null && document.readyState === 'complete' &&
        Boolean(win.gBrowser && win.gBrowser.tabs);
};

// The open browser windows which have their tabs.
var browserWindows = function*() {
    const windows = Services.wm.getEnumerator('navigator:browser');
    while ( windows.hasMoreElements() ) {
        const win = windows.getNext();
        if ( win.closed === false && hasTabs(win) ) { yield win; }
    }
};

// The one used last, null if there is none.
var recentBrowserWindow = function() {
    const recent = Services.wm.getMostRecentWindow('navigator:browser');
    if ( recent !== null && hasTabs(recent) ) { return recent; }
    return Array.from(browserWindows()).pop() || null;
};

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// WebExtension match patterns (https://mdn.io/Match_patterns).
var MatchPattern = class {
    constructor(patterns) {
        this.matchers = [];
        for ( const pattern of [].concat(patterns) ) {
            const matcher = MatchPattern.compile(pattern);
            if ( matcher !== null ) { this.matchers.push(matcher); }
        }
    }
    matches(url) {
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            return false;
        }
        return this.matchesURL(parsed);
    }
    // `url`: an already parsed URL object.
    matchesURL(url) {
        return this.matchers.some(matcher => matcher(url));
    }
    static compile(pattern) {
        if ( pattern === '<all_urls>' ) {
            return url => MatchPattern.ALL_URLS_SCHEMES.has(url.protocol.slice(0, -1));
        }
        // A scheme without an authority (`abp:*`, `data:*`): the rest of
        // the URL is matched as a whole.
        const opaque = /^([a-z][a-z0-9+.-]*):(?!\/\/)(.*)$/.exec(pattern);
        if ( opaque !== null ) {
            const [ , scheme, rest ] = opaque;
            const reRest = new RegExp(`^${rest.split('*').map(escapeRegex).join('.*')}$`);
            return url => url.protocol === `${scheme}:` &&
                reRest.test(url.href.slice(scheme.length + 1));
        }
        const match = /^(\*|[a-z][a-z0-9+.-]*):\/\/(\*|\*\.[^/*]+|[^/*]*)(\/.*)$/.exec(pattern);
        if ( match === null ) { return null; }
        const [ , scheme, host, path ] = match;
        const schemes = scheme === '*'
            ? MatchPattern.WILDCARD_SCHEMES
            : new Set([ scheme ]);
        const reHost = host === '*'
            ? null
            : host.startsWith('*.')
                ? new RegExp(`(?:^|\\.)${escapeRegex(host.slice(2))}$`)
                : new RegExp(`^${escapeRegex(host)}$`);
        const rePath = new RegExp(`^${path.split('*').map(escapeRegex).join('.*')}$`);
        return url => {
            if ( schemes.has(url.protocol.slice(0, -1)) === false ) { return false; }
            if ( reHost !== null && reHost.test(url.hostname) === false ) { return false; }
            return rePath.test(url.pathname + url.search);
        };
    }
};
MatchPattern.ALL_URLS_SCHEMES = new Set([ 'http', 'https', 'ws', 'wss', 'ftp', 'file' ]);
MatchPattern.WILDCARD_SCHEMES = new Set([ 'http', 'https', 'ws', 'wss' ]);

/******************************************************************************/

// The UUID of this profile's moz-extension origin, or ''.
const savedUUID = function() {
    let uuid = '';
    try {
        uuid = Services.prefs.getCharPref(PREF_UUID);
    } catch {
    }
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid) ? uuid : '';
};

const uuidForExtension = function() {
    let uuid = savedUUID();
    if ( uuid === '' ) {
        uuid = Cc['@mozilla.org/uuid-generator;1']
            .getService(Ci.nsIUUIDGenerator)
            .generateUUID().toString().slice(1, -1);
        Services.prefs.setCharPref(PREF_UUID, uuid);
    }
    return uuid;
};

const getUILocale = function() {
    try {
        return Cc['@mozilla.org/chrome/chrome-registry;1']
            .getService(Ci.nsIXULChromeRegistry)
            .getSelectedLocale('global');
    } catch {
    }
    try {
        return Services.prefs.getCharPref('general.useragent.locale');
    } catch {
    }
    return 'en-US';
};

// Legacy uBO waited for the hidden window too: creating a windowless browser
// earlier in the startup sequence can break the browser's appearance on
// Windows.
const whenHiddenWindowReady = async function(isCancelled) {
    let delay = 5;
    for (;;) {
        let doc = null;
        try {
            doc = appShell.hiddenDOMWindow && appShell.hiddenDOMWindow.document;
        } catch {
        }
        if ( doc && doc.readyState === 'complete' ) { return true; }
        if ( isCancelled() ) { return false; }
        await new Promise(resolve => { setTimeout(resolve, delay); });
        delay = Math.min(delay * 2, 500);
    }
};

// The browser sets up its cryptography at the first use of it. From a worker,
// that aborts the browser: nsNSSComponent.cpp has
// MOZ_RELEASE_ASSERT(NS_IsMainThread()). uBO's checksums (crypto.subtle) in the
// port's engine worker can be the first use, where there is little to compile:
// Basilisk then quit at every launch. Set up here first, on the main thread.
const setUpCryptography = function() {
    try {
        Cc['@mozilla.org/psm;1'].getService(Ci.nsISupports);
    } catch (ex) {
        Cu.reportError(ex);
    }
};

/******************************************************************************/

// `var`: shared with the scripts loaded above.
var windowUtilsOf = win => win.QueryInterface(Ci.nsIInterfaceRequestor)
    .getInterface(Ci.nsIDOMWindowUtils);

var outerWindowIdOf = function(win) {
    try {
        return windowUtilsOf(win).outerWindowID;
    } catch {
    }
    return 0;
};

var logMessage = message => {
    Services.console.logStringMessage(`uBlock UXP: ${message}`);
};

/******************************************************************************/

// UXP stops any page script that runs past dom.max_script_run_time (15 s),
// without asking (dom.always_stop_slow_scripts), and then blocks every
// script of that page. Firefox runs extension background pages in their own
// process, where they are never stopped. On UXP, uBO compiling its filter
// lists at first install runs a ~16 s task; reloading them later, ~9 s.
//
// So while uBO boots, the limit is relaxed -- on the default branch: in
// memory only, and a value the user set takes precedence -- until uBO has
// built its filters, BOOT_WINDOW_MS at most. Afterwards UXP's limit applies;
// if it still stops the background page (a list update on a slow machine),
// the extension restarts the page, with a new boot window. Repeated stops
// keep the limit relaxed for the rest of the session.

const SLOW_SCRIPT_PREF = 'dom.max_script_run_time';
const BOOT_SCRIPT_RUN_TIME = 120;
const BOOT_WINDOW_MS = 180000;
const RESTARTS_BEFORE_STAYING_RELAXED = 3;
const RESTART_PERIOD_MS = 600000;

const SlowScriptLimit = class {
    constructor() {
        this.saved = undefined;
        this.timer = null;
        this.permanent = false;
    }

    relaxForBoot() {
        this.relax();
        if ( this.permanent ) { return; }
        clearTimeout(this.timer);
        this.timer = setTimeout(( ) => { this.restore(); }, BOOT_WINDOW_MS);
    }

    stayRelaxed() {
        this.permanent = true;
        clearTimeout(this.timer);
        this.timer = null;
        this.relax();
    }

    endBoot() {
        if ( this.permanent === false ) {
            this.restore();
        }
    }

    relax() {
        const branch = Services.prefs.getDefaultBranch('');
        if ( this.saved === undefined ) {
            try {
                this.saved = branch.getIntPref(SLOW_SCRIPT_PREF);
            } catch {
                this.saved = null;
            }
            if ( Services.prefs.prefHasUserValue(SLOW_SCRIPT_PREF) ) {
                logMessage(`${SLOW_SCRIPT_PREF} is set by the user, uBO may be stopped while it loads filters`);
            }
        }
        branch.setIntPref(SLOW_SCRIPT_PREF, BOOT_SCRIPT_RUN_TIME);
    }

    restore() {
        clearTimeout(this.timer);
        this.timer = null;
        if ( this.saved === undefined ) { return; }
        // 10 s is Gecko's fallback when the pref has no default value.
        Services.prefs.getDefaultBranch('').setIntPref(
            SLOW_SCRIPT_PREF,
            this.saved !== null ? this.saved : 10
        );
        this.saved = undefined;
    }
};

/******************************************************************************/

// With JavaScript off (`javascript.enabled`), UXP runs no script of a
// moz-extension: page either: uBO's background page would never start, nor
// would its popup and dashboard work. Firefox exempts extensions' pages
// (PrincipalImmuneToScriptPolicy()); in UXP, the engine's domain policy
// makes such exceptions, by address: uBO's alone.
// Web pages stay without scripts. The engine has one domain policy at a time,
// for whoever asks first, so ours is there only while JavaScript is off. A
// page keeps what applied as it was loaded.

const JAVASCRIPT_PREF = 'javascript.enabled';

const ScriptExemption = class {
    constructor(uri) {
        this.uri = uri;
        this.policy = null;
    }

    start() {
        Services.prefs.addObserver(JAVASCRIPT_PREF, this, false);
        this.observe();
    }

    stop() {
        Services.prefs.removeObserver(JAVASCRIPT_PREF, this);
        this.end();
    }

    observe() {
        if ( Services.prefs.getBoolPref(JAVASCRIPT_PREF) ) {
            this.end();
            return;
        }
        if ( this.policy !== null ) { return; }
        const ssm = Services.scriptSecurityManager;
        if ( ssm.domainPolicyActive ) {
            logMessage(`${JAVASCRIPT_PREF} is off and another add-on decides where scripts run: uBO may not start`);
            return;
        }
        this.policy = ssm.activateDomainPolicy();
        this.policy.whitelist.add(this.uri);
    }

    end() {
        if ( this.policy === null ) { return; }
        this.policy.deactivate();
        this.policy = null;
    }
};

/******************************************************************************/

// moz-extension: for this extension, served the way Firefox serves it.
//
// UXP's moz-extension: handler substitutes the package's jar:file: URL, and
// its channels report that jar:file: URI. UXP's script loader takes a
// module's base URL from it (Firefox reports the moz-extension: URL there;
// UXP does so for resource: only), so every `import` resolved to a jar:file:
// URL, and a module which a page both loads with <script type="module"> and
// imports -- every uBO page does so with i18n.js -- ran twice, once per URL.
// This handler stands in for UXP's for the session (UXP's is restored at
// shutdown): our own files stream through channels which keep their
// moz-extension: URL, CSS localized as by Firefox. URL parsing, other
// extensions' URLs and substitutions remain UXP's handler's. Which files
// web pages may load (web_accessible_resources): see ContentPolicy.

const MOZ_EXTENSION_CONTRACT = '@mozilla.org/network/protocol;1?name=moz-extension';

const MIME_TYPES = new Map([
    [ 'css', 'text/css' ],
    [ 'dat', 'text/plain' ],
    [ 'gif', 'image/gif' ],
    [ 'html', 'text/html' ],
    [ 'ico', 'image/x-icon' ],
    [ 'jpg', 'image/jpeg' ],
    [ 'js', 'application/javascript' ],
    [ 'json', 'application/json' ],
    [ 'md', 'text/plain' ],
    [ 'png', 'image/png' ],
    [ 'svg', 'image/svg+xml' ],
    [ 'ttf', 'font/ttf' ],
    [ 'txt', 'text/plain' ],
    [ 'woff', 'font/woff' ],
    [ 'woff2', 'font/woff2' ],
    [ 'xml', 'text/xml' ],
]);
const TEXT_TYPE = /^(?:text\/|application\/(?:javascript|json)$|image\/svg)/;

// The host which the chrome package `page-scripts` maps to (chrome.manifest,
// tools/make-uxp.mjs): the scripts for pages' own global, from memory.
const PAGE_SCRIPTS_HOST = 'page-scripts';

const ExtensionProtocol = class {
    constructor(extension) {
        this.extension = extension;
        this.registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
        this.classID = Components.ID(Cc['@mozilla.org/uuid-generator;1']
            .getService(Ci.nsIUUIDGenerator)
            .generateUUID().toString());
        this.originalClassID = null;
        this.original = null;
        this.QueryInterface = XPCOMUtils.generateQI([
            Ci.nsIProtocolHandler,
            Ci.nsISubstitutingProtocolHandler,
            Ci.nsIFactory,
        ]);
    }

    register() {
        this.original = Services.io.getProtocolHandler('moz-extension')
            .QueryInterface(Ci.nsISubstitutingProtocolHandler);
        this.original.setSubstitution(this.extension.uuid, this.extension.rootURI);
        this.originalClassID = this.registrar.contractIDToCID(MOZ_EXTENSION_CONTRACT);
        this.registrar.registerFactory(
            this.classID,
            'uBlock UXP moz-extension protocol',
            MOZ_EXTENSION_CONTRACT,
            this
        );
    }

    unregister() {
        this.registrar.registerFactory(this.originalClassID, '', MOZ_EXTENSION_CONTRACT, null);
        this.registrar.unregisterFactory(this.classID, this);
        this.original.setSubstitution(this.extension.uuid, null);
    }

    // nsIFactory
    createInstance(outer, iid) {
        if ( outer !== null ) { throw Components.Exception('', Cr.NS_ERROR_NO_AGGREGATION); }
        return this.QueryInterface(iid);
    }

    lockFactory() {
    }

    // nsIProtocolHandler
    get scheme() {
        return 'moz-extension';
    }

    get defaultPort() {
        return this.original.defaultPort;
    }

    // Static: UXP takes per-URL flags from native handlers only. As in
    // Firefox for web-accessible resources, loadable and fetchable by
    // anyone; ContentPolicy restricts the other files.
    get protocolFlags() {
        const p = Ci.nsIProtocolHandler;
        return p.URI_STD | p.URI_IS_LOCAL_RESOURCE |
            p.URI_LOADABLE_BY_ANYONE | (p.URI_FETCHABLE_BY_ANYONE || 0);
    }

    allowPort(port, scheme) {
        return this.original.allowPort(port, scheme);
    }

    newURI(spec, charset, baseURI) {
        return this.original.newURI(spec, charset, baseURI);
    }

    // UXP's handler's answer. A host without an extension, which any page may
    // ask for, fails as there, without a script error of ours.
    originalChannel(method, ...args) {
        try {
            return this.original[method](...args);
        } catch (ex) {
            Components.returnCode = ex.result || Cr.NS_ERROR_NOT_AVAILABLE;
        }
        return null;
    }

    // Without a load info, so nothing to tell a redirect by: Gecko tries
    // this one again for what newChannel2() refused. Never for our files.
    newChannel(uri) {
        if ( uri.host !== this.extension.uuid ) {
            return this.originalChannel('newChannel', uri);
        }
        Components.returnCode = Cr.NS_ERROR_NOT_AVAILABLE;
        return null;
    }

    newChannel2(uri, loadInfo) {
        if ( uri.host !== this.extension.uuid ) {
            const bytes = this.pageScriptOf(uri, loadInfo);
            return bytes !== null
                ? this.channelOf(uri, loadInfo, this.streamOf(bytes), 'application/javascript')
                : this.originalChannel('newChannel2', uri, loadInfo);
        }
        if ( this.isForeignRedirect(uri, loadInfo) ) {
            Components.returnCode = Cr.NS_ERROR_NOT_AVAILABLE;
            return null;
        }
        const { rootURI } = this.extension;
        const filePath = uri.QueryInterface(Ci.nsIURL).filePath;
        // "./path", as UXP's handler resolves it: what looks like a scheme
        // in the path ("/data:...", "/file:///...") is no URL of its own.
        const fileURI = Services.io.newURI(`.${filePath}`, null, rootURI);
        if ( fileURI.spec.startsWith(rootURI.spec) === false ) {
            Components.returnCode = Cr.NS_ERROR_FILE_NOT_FOUND;
            return null;
        }
        const source = NetUtil.newChannel({
            uri: fileURI,
            loadUsingSystemPrincipal: true,
        });
        const match = /\.([a-z0-9]+)$/i.exec(filePath);
        const type = match !== null && MIME_TYPES.get(match[1].toLowerCase()) ||
            'application/octet-stream';
        let stream;
        try {
            stream = source.open2();
        } catch (ex) {
            // A file not in the package (uBO looks for optional ones): the
            // load fails, as with UXP's handler, without a script error.
            Components.returnCode = ex.result || Cr.NS_ERROR_FILE_NOT_FOUND;
            return null;
        }
        if ( type === 'text/css' ) {
            stream = this.localizedStream(stream);
        }
        return this.channelOf(uri, loadInfo, stream, type);
    }

    channelOf(uri, loadInfo, stream, type) {
        const channel = Cc['@mozilla.org/network/input-stream-channel;1']
            .createInstance(Ci.nsIInputStreamChannel);
        channel.setURI(uri);
        channel.contentStream = stream;
        const result = channel.QueryInterface(Ci.nsIChannel);
        if ( loadInfo !== null ) {
            result.loadInfo = loadInfo;
        }
        result.contentType = type;
        if ( TEXT_TYPE.test(type) ) {
            result.contentCharset = 'UTF-8';
        }
        return result;
    }

    // A script for pages' own global (api-content.js, PageScripts), or null:
    // for the browser's loads only. A page which tries this host gets what it
    // gets for any host without an extension.
    pageScriptOf(uri, loadInfo) {
        const { contentScripts } = this.extension;
        if ( uri.host !== PAGE_SCRIPTS_HOST || contentScripts === null || loadInfo === null ) {
            return null;
        }
        const isSystem = principal => principal !== null &&
            Services.scriptSecurityManager.isSystemPrincipal(principal);
        if ( isSystem(loadInfo.loadingPrincipal) === false ) { return null; }
        if ( isSystem(loadInfo.triggeringPrincipal) === false ) { return null; }
        return contentScripts.pageScripts.bytesAt(uri.path);
    }

    // Gecko asks content policies about a load once, not about where a
    // server redirects it: our files would be open to any site, uBO's own
    // pages included, in a frame (WebAccessiblePolicy turns away direct
    // loads).
    // A load checked already is a redirect: to be one which uBO asked for.
    isForeignRedirect(uri, loadInfo) {
        if ( loadInfo === null || loadInfo.initialSecurityCheckDone !== true ) { return false; }
        return this.extension.ownRedirects.delete(uri.spec) === false;
    }

    // __MSG_name__ in style sheets, as Firefox localizes them.
    localizedStream(stream) {
        let text;
        try {
            text = NetUtil.readInputStreamToString(stream, stream.available(), { charset: 'UTF-8' });
        } finally {
            stream.close();
        }
        return this.streamOf(unescape(encodeURIComponent(this.extension.localizeString(text))));
    }

    // `bytes`: a character per byte.
    streamOf(bytes) {
        const out = Cc['@mozilla.org/io/string-input-stream;1']
            .createInstance(Ci.nsIStringInputStream);
        out.setData(bytes, bytes.length);
        return out;
    }

    // nsISubstitutingProtocolHandler
    setSubstitution(root, baseURI) {
        this.original.setSubstitution(root, baseURI);
    }

    getSubstitution(root) {
        return this.original.getSubstitution(root);
    }

    hasSubstitution(root) {
        return this.original.hasSubstitution(root);
    }

    resolveURI(uri) {
        return this.original.resolveURI(uri);
    }
};

/******************************************************************************/

// A content policy, which Gecko asks about every load before it starts:
// - Which of the extension's files others may load: web_accessible_resources
//   only, as in Firefox (where the protocol handler's per-URL flags say so).
//   The browser, the extension's pages and its content scripts may load any.
//   A web page's load of a web-accessible resource goes through the
//   extension's webRequest.onBeforeRequest listeners, which may cancel it
//   (see api-webrequest.js, onResourceLoad()).
// - Page elements loading what they show, which the extension may hide
//   there and then, and scripts and style sheets it would block, refused
//   before their request is made (see api-content.js, ElementLoads).

const ContentPolicy = class {
    constructor(extension) {
        this.extension = extension;
        this.registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
        this.categories = Cc['@mozilla.org/categorymanager;1'].getService(Ci.nsICategoryManager);
        this.classID = Components.ID(Cc['@mozilla.org/uuid-generator;1']
            .getService(Ci.nsIUUIDGenerator)
            .generateUUID().toString());
        this.contractID = `@${NAME_PREFIX}/content-policy;1`;
        this.QueryInterface = XPCOMUtils.generateQI([ Ci.nsIContentPolicy, Ci.nsIFactory ]);
        // Gecko consults the policy for a moment after it is unregistered
        // (category changes reach the content policy service in a later
        // task), when bootstrap.js may have unloaded this module, globals
        // included: what that takes is kept here.
        this.ACCEPT = Ci.nsIContentPolicy.ACCEPT;
        this.REJECT = Ci.nsIContentPolicy.REJECT_REQUEST;
        this.registered = false;
    }

    register() {
        this.registrar.registerFactory(
            this.classID,
            'uBlock UXP content policy',
            this.contractID,
            this
        );
        this.categories.addCategoryEntry('content-policy', this.contractID, this.contractID, false, true);
        this.registered = true;
    }

    unregister() {
        this.registered = false;
        this.categories.deleteCategoryEntry('content-policy', this.contractID, false);
        this.registrar.unregisterFactory(this.classID, this);
    }

    // nsIFactory
    createInstance(outer, iid) {
        if ( outer !== null ) { throw Components.Exception('', Cr.NS_ERROR_NO_AGGREGATION); }
        return this.QueryInterface(iid);
    }

    lockFactory() {
    }

    // A content script's expanded principal includes the extension's.
    isPrivileged(requestOrigin, principal) {
        const { origin } = this.extension;
        if ( principal ) {
            if ( Services.scriptSecurityManager.isSystemPrincipal(principal) ) { return true; }
            const requester = principal.originNoSuffix;
            return requester === origin ||
                requester.startsWith('[Expanded Principal') && requester.includes(origin);
        }
        return !requestOrigin || requestOrigin.prePath === origin;
    }

    // nsIContentPolicy
    shouldLoad(contentType, location, requestOrigin, context, mimeTypeGuess, extra, requestPrincipal) {
        if ( this.registered === false ) { return this.ACCEPT; }
        if ( location.schemeIs('moz-extension') ) {
            return this.shouldLoadResource(contentType, location, requestOrigin, context, extra, requestPrincipal);
        }
        const { elementLoads } = this.extension;
        if ( elementLoads === null ) { return this.ACCEPT; }
        try {
            if ( elementLoads.refusable(contentType) ) {
                if ( elementLoads.refuses(contentType, location, requestOrigin, context, requestPrincipal) ) {
                    return this.REJECT;
                }
            } else if ( elementLoads.watches(contentType) ) {
                elementLoads.onLoad(contentType, location, requestOrigin, context, requestPrincipal);
            }
        } catch (ex) {
            Cu.reportError(ex);
        }
        return this.ACCEPT;
    }

    shouldLoadResource(contentType, location, requestOrigin, context, extra, requestPrincipal) {
        const { ACCEPT, REJECT } = this;
        if ( location.host !== this.extension.uuid ) { return ACCEPT; }
        if ( this.isPrivileged(requestOrigin, requestPrincipal) ) { return ACCEPT; }
        if ( this.extension.webAccessible.matches(location.spec) === false ) { return REJECT; }
        // Gecko checks a document load twice, from the docshell and then for
        // the load itself: the listeners see it once (uBO's secrets are
        // single-use).
        if ( extra instanceof Ci.nsISupportsString && extra.data === 'conPolCheckFromDocShell' ) {
            return ACCEPT;
        }
        const { webRequest } = this.extension;
        if ( webRequest === null ) { return ACCEPT; }
        try {
            const cancelled = webRequest.onResourceLoad(
                contentType, location, requestOrigin, context, requestPrincipal
            );
            return cancelled ? REJECT : ACCEPT;
        } catch (ex) {
            Cu.reportError(ex);
        }
        return ACCEPT;
    }

    shouldProcess() {
        return this.ACCEPT;
    }
};

/******************************************************************************/

// The background page lives in a windowless browser, inside a content
// frame -- the same arrangement Firefox uses for WebExtension background
// pages.

const BackgroundPage = class {
    constructor(extension) {
        this.extension = extension;
        this.windowless = null;
        this.progressListener = null;
        this.frame = null;
        this.stopped = false;
    }

    get window() {
        return this.frame !== null ? this.frame.contentWindow : null;
    }

    get innerWindowID() {
        const own = this.window;
        if ( own === null ) { return 0; }
        try {
            return windowUtilsOf(own).currentInnerWindowID;
        } catch {
        }
        return 0;
    }

    isWindow(win) {
        const own = this.window;
        if ( own === null || win === null ) { return false; }
        const id = outerWindowIdOf(own);
        return id !== 0 && id === outerWindowIdOf(win);
    }

    async start() {
        const ready = await whenHiddenWindowReady(( ) => this.stopped);
        if ( ready === false ) { return; }
        setUpCryptography();
        this.windowless = appShell.createWindowlessBrowser(true);
        await this.loadHostDocument();
        if ( this.stopped ) { return; }
        const doc = this.windowless.document;
        const frame = doc.createElementNS(XUL_NS, 'iframe');
        frame.setAttribute('type', 'content');
        frame.setAttribute('disablehistory', 'true');
        frame.setAttribute('src', this.extension.getURL(this.extension.manifest.background.page));
        this.frame = frame;
        doc.documentElement.appendChild(frame);
    }

    loadHostDocument() {
        return new Promise(resolve => {
            this.windowless.QueryInterface(Ci.nsIInterfaceRequestor);
            const webProgress = this.windowless.getInterface(Ci.nsIWebProgress);
            // Held here: web progress listeners are referenced weakly.
            this.progressListener = {
                QueryInterface: XPCOMUtils.generateQI([
                    Ci.nsIWebProgressListener,
                    Ci.nsISupportsWeakReference,
                ]),
                onStateChange: (progress, request, flags) => {
                    if ( !request ) { return; }
                    if ( (flags & Ci.nsIWebProgressListener.STATE_STOP) === 0 ) { return; }
                    webProgress.removeProgressListener(this.progressListener);
                    this.progressListener = null;
                    resolve();
                },
                onLocationChange() {},
                onProgressChange() {},
                onStatusChange() {},
                onSecurityChange() {},
            };
            webProgress.addProgressListener(
                this.progressListener,
                Ci.nsIWebProgress.NOTIFY_STATE_DOCUMENT
            );
            this.windowless.document.location =
                `data:application/vnd.mozilla.xul+xml;charset=utf-8,<window id='${this.extension.uuid}'/>`;
        });
    }

    stop() {
        this.stopped = true;
        this.frame = null;
        this.progressListener = null;
        if ( this.windowless !== null ) {
            this.windowless.close();
            this.windowless = null;
        }
    }
};

/******************************************************************************/

var Extension = class {
    constructor(data, reason, hooks) {
        this.id = data.id;
        this.version = data.version;
        this.rootURI = data.resourceURI;
        this.startupReason = reason;
        this.previousVersion = data.oldVersion;
        this.hooks = hooks;
        tasks = { running: true };
        this.tasks = tasks;
        this.uuid = '';
        this.baseURI = null;
        this.origin = '';
        this.manifest = null;
        this.manifestLocalized = undefined;
        this.locales = null;
        this.hostPermissions = null;
        this.webAccessible = null;
        this.contexts = new Map();
        this.shutdownCallbacks = [];
        this.background = null;
        this.backgroundLoads = 0;
        this.backgroundRestarts = [];
        this.slowScriptLimit = new SlowScriptLimit();
        this.coreAPIs = null;
        this.apiModules = [];
        this.tabTracker = null;
        this.webRequest = null;
        // Where uBO redirects requests to among its own files, until they
        // are: see ExtensionProtocol.isForeignRedirect().
        this.ownRedirects = new Set();
        this.contentScripts = null;
        this.elementLoads = null;
        this.messaging = null;
        // What this layer does differently from Firefox on its own, unless
        // uBO turns it off (browser.uxp.configure(): its uxp* advanced
        // settings).
        this.uxpOptions = { fastMessages: true, offThreadResponses: true };
        this.shutdownStarted = false;
        this.consoleListener = {
            observe: message => { this.onConsoleMessage(message); },
            QueryInterface: XPCOMUtils.generateQI([ Ci.nsIConsoleListener ]),
        };
    }

    async startup() {
        this.manifest = JSON.parse(this.readPackageFile('manifest.json'));
        this.locales = this.loadLocales();
        this.uuid = uuidForExtension();
        this.baseURI = Services.io.newURI(`moz-extension://${this.uuid}/`, null, null);
        this.origin = `moz-extension://${this.uuid}`;
        this.hostPermissions = new MatchPattern(
            (this.manifest.permissions || []).filter(p => p === '<all_urls>' || p.includes('://'))
        );
        this.webAccessible = new MatchPattern(
            (this.manifest.web_accessible_resources || []).map(path =>
                `${this.origin}/${path.replace(/^\//, '')}`
            )
        );
        this.registerOrigin();
        // Created in dependency order: webRequest uses the tab tracker,
        // content scripts the tab tracker and messaging, the browser UI the
        // tab tracker.
        const tabs = createTabsAPIs(this);
        const webRequest = createWebRequestAPIs(this);
        this.coreAPIs = createCoreAPIs(this);
        const content = createContentAPIs(this);
        const ui = createUIAPIs(this);
        const network = createNetworkAPIs(this);
        this.apiModules = [ this.coreAPIs, tabs, webRequest, content, ui, network ];
        // Other ad blockers enabled beside the port: offers to disable them.
        createOtherBlockersNotice(this);
        Services.obs.addObserver(this, 'document-element-inserted', false);
        Services.obs.addObserver(this, 'inner-window-destroyed', false);
        Services.console.registerListener(this.consoleListener);
        await this.startBackground();
    }

    // Each step on its own: one that fails doesn't keep the others from
    // undoing what they have to (observers, requests held, the toolbar
    // button, the browser's settings). `closePages`: the extension goes
    // away (a disable, an uninstall), see closePages(); otherwise its pages
    // stay for the next runtime, still (see stopPages(),
    // reloadOrphanPages()).
    shutdown(closePages = false) {
        if ( this.shutdownStarted ) { return; }
        this.shutdownStarted = true;
        this.tasks.running = false;
        const step = fn => {
            try {
                fn();
            } catch (ex) {
                Cu.reportError(ex);
            }
        };
        step(( ) => { Services.obs.removeObserver(this, 'document-element-inserted'); });
        step(( ) => { Services.obs.removeObserver(this, 'inner-window-destroyed'); });
        step(( ) => { Services.console.unregisterListener(this.consoleListener); });
        step(( ) => { this.slowScriptLimit.restore(); });
        for ( const context of Array.from(this.contexts.values()) ) {
            step(( ) => { context.unload(); });
        }
        this.contexts.clear();
        if ( this.background !== null ) {
            step(( ) => { this.background.stop(); });
            this.background = null;
        }
        for ( const callback of this.shutdownCallbacks.reverse() ) {
            step(callback);
        }
        this.shutdownCallbacks = [];
        if ( closePages ) {
            step(( ) => { this.closePages(); });
        } else {
            step(( ) => { this.stopPages(); });
        }
    }

    // The extension's pages kept for the next runtime have no API any more:
    // one still loading (a dashboard pane opened a moment before) would run
    // the rest of its scripts against it and fail on what it no longer
    // answers. Their loads stop here, their frames' too, until the next
    // runtime reloads them. Firefox closes them instead.
    stopPages() {
        for ( const { tab } of Array.from(this.ownTabs()) ) {
            tab.linkedBrowser.stop();
        }
    }

    // The extension's pages in the browser's tabs.
    * ownTabs() {
        for ( const win of browserWindows() ) {
            for ( const tab of win.gBrowser.tabs ) {
                let url = '';
                try {
                    url = tab.linkedBrowser.currentURI.spec;
                } catch {
                }
                if ( this.isOwnURL(url) ) { yield { win, tab }; }
            }
        }
    }

    // The page uBO's document-blocked.html stands in for (traffic.js:
    // ?details=<JSON>, its `url`), or ''.
    blockedPageOf(url) {
        if ( url.startsWith(`${this.origin}/document-blocked.html?`) === false ) { return ''; }
        try {
            const match = /[?&]details=([^&#]+)/.exec(url);
            const blocked = JSON.parse(decodeURIComponent(match[1])).url;
            if ( /^https?:\/\//.test(blocked) ) { return blocked; }
        } catch {
        }
        return '';
    }

    // A disable or an uninstall closes the extension's pages, as Firefox
    // does: left open, they would run on without an API (the dashboard
    // retrying forever). A window left with no tab gets a new one; a
    // popup window (the logger's) closes. A page uBO blocked, in its tab,
    // loads instead: nothing blocks it any more.
    closePages() {
        const byWindow = new Map();
        for ( const { win, tab } of Array.from(this.ownTabs()) ) {
            const blocked = this.blockedPageOf(tab.linkedBrowser.currentURI.spec);
            if ( blocked !== '' ) {
                tab.linkedBrowser.loadURI(blocked);
                continue;
            }
            if ( byWindow.has(win) === false ) { byWindow.set(win, []); }
            byWindow.get(win).push(tab);
        }
        for ( const [ win, tabs ] of byWindow ) {
            const { gBrowser } = win;
            if ( tabs.length === gBrowser.tabs.length ) {
                if ( win.toolbar.visible === false ) {
                    win.close();
                    continue;
                }
                const url = typeof win.BROWSER_NEW_TAB_URL === 'string'
                    ? win.BROWSER_NEW_TAB_URL
                    : 'about:blank';
                gBrowser.selectedTab = gBrowser.addTab(url, {});
            }
            for ( const tab of tabs ) {
                gBrowser.removeTab(tab, { animate: false });
            }
        }
    }

    // After an upgrade or a runtime.reload(), the pages the stopped runtime
    // left open have no API (their context went with it); reloaded, they
    // get this runtime's, and stay where the user had them. Once this
    // runtime's background page has loaded: theirs to talk to. A page with
    // a context of this runtime is left as it is; so is every page at the
    // browser's launch (none is older than the runtime).
    reloadOrphanPages() {
        for ( const { tab } of Array.from(this.ownTabs()) ) {
            const browser = tab.linkedBrowser;
            let innerWindowID = 0;
            try {
                innerWindowID = windowUtilsOf(browser.contentWindow).currentInnerWindowID;
            } catch {
            }
            if ( this.contexts.has(innerWindowID) ) { continue; }
            browser.reload();
        }
    }

    onShutdown(callback) {
        this.shutdownCallbacks.push(callback);
    }

    // The browser quits: the Add-ons Manager stops add-ons after the windows
    // have closed and before IndexedDB shuts down. Left running, the page
    // would go on into the profile's shutdown, where its IndexedDB
    // transactions fail (uBO saving lists it has just downloaded); Firefox
    // 52 stopped its background pages here too. A transaction still running
    // is aborted, as a whole. The rest stays as it is: prefs keep their
    // values across restarts.
    onAppShutdown() {
        if ( this.background === null ) { return; }
        this.background.stop();
        this.background = null;
    }

    // The add-on removed (not updated): what it leaves behind goes too, as
    // with Firefox's WebExtensions -- the data of its moz-extension origin
    // (uBO's cache, its pages' localStorage), storage.local, its toolbar
    // button's place, the runtime's prefs with the UUID among them. The
    // admin's managed storage stays. bootstrap.js calls this whether the
    // add-on was enabled or not; its privacy settings were restored when it
    // stopped.
    static uninstall(data) {
        const uuid = savedUUID();
        if ( uuid !== '' ) {
            const principal = Services.scriptSecurityManager.createCodebasePrincipal(
                Services.io.newURI(`moz-extension://${uuid}/`, null, null),
                { addonId: data.id }
            );
            Cc['@mozilla.org/dom/quota-manager-service;1']
                .getService(Ci.nsIQuotaManagerService)
                .clearStoragesForPrincipal(principal);
        }
        Services.obs.notifyObservers(null, 'clear-origin-attributes-data',
            JSON.stringify({ addonId: data.id })
        );
        forgetCoreData(data.id);
        forgetBrowserUI();
        for ( const name of Services.prefs.getChildList(PREF_BRANCH, {}) ) {
            if ( name === PREF_MANAGED_STORAGE ) { continue; }
            Services.prefs.clearUserPref(name);
        }
    }

    /**************************************************************************/

    // See SlowScriptLimit.

    startBackground() {
        this.slowScriptLimit.relaxForBoot();
        this.webRequest.startPriming();
        this.background = new BackgroundPage(this);
        return this.background.start();
    }

    // uBO calls webRequest.handlerBehaviorChanged() right after it has
    // (re)built its filtering engines.
    onFiltersReady() {
        this.slowScriptLimit.endBoot();
    }

    onConsoleMessage(message) {
        if ( message instanceof Ci.nsIScriptError === false ) { return; }
        if ( /^(?:Error: )?Script terminated by timeout/.test(message.errorMessage) === false ) { return; }
        if ( this.background === null || message.innerWindowID === 0 ) { return; }
        if ( message.innerWindowID !== this.background.innerWindowID ) { return; }
        dispatch(( ) => { this.restartBackground(); });
    }

    restartBackground() {
        if ( this.shutdownStarted || this.background === null ) { return; }
        const now = Date.now();
        this.backgroundRestarts = this.backgroundRestarts.filter(t => now - t < RESTART_PERIOD_MS);
        this.backgroundRestarts.push(now);
        const count = this.backgroundRestarts.length;
        if ( count > 2 * RESTARTS_BEFORE_STAYING_RELAXED ) {
            logMessage(`the background page keeps being stopped (${SLOW_SCRIPT_PREF}); not restarting it again`);
            return;
        }
        if ( count >= RESTARTS_BEFORE_STAYING_RELAXED ) {
            this.slowScriptLimit.stayRelaxed();
        }
        logMessage(`the background page ran past ${SLOW_SCRIPT_PREF} and was stopped; restarting it`);
        this.background.stop();
        this.startBackground().catch(reason => { Cu.reportError(reason); });
    }

    reload() {
        this.hooks.reload();
    }

    /**************************************************************************/

    registerOrigin() {
        const protocol = new ExtensionProtocol(this);
        protocol.register();
        const contentPolicy = new ContentPolicy(this);
        contentPolicy.register();

        const policy = Cc['@mozilla.org/addons/policy-service;1']
            .getService(Ci.nsIAddonPolicyService).wrappedJSObject;
        // Global callbacks: chain to whatever was registered before.
        const ownHost = uri => uri.host === this.uuid;
        const previousAddonId = policy.setExtensionURIToAddonIdCallback(uri => {
            if ( ownHost(uri) ) { return this.id; }
            return previousAddonId ? previousAddonId(uri) : '';
        });
        const previousLoadable = policy.setExtensionURILoadCallback(uri => {
            if ( ownHost(uri) ) { return this.webAccessible.matches(uri.spec); }
            return previousLoadable ? previousLoadable(uri) : false;
        });
        // Per add-on callbacks. Host permissions never cover file: URLs (as in
        // Firefox).
        policy.setAddonLoadURICallback(this.id, uri => {
            if ( uri.schemeIs('file') ) { return false; }
            return this.hostPermissions.matches(uri.spec);
        });
        policy.setAddonHasPermissionCallback(this.id, permission =>
            (this.manifest.permissions || []).includes(permission)
        );
        policy.setAddonLocalizeCallback(this.id, s => this.localizeString(s));
        const scriptExemption = new ScriptExemption(this.baseURI);
        scriptExemption.start();

        this.onShutdown(( ) => {
            scriptExemption.stop();
            policy.setExtensionURIToAddonIdCallback(previousAddonId);
            policy.setExtensionURILoadCallback(previousLoadable);
            policy.setAddonLoadURICallback(this.id, null);
            policy.setAddonHasPermissionCallback(this.id, null);
            policy.setAddonLocalizeCallback(this.id, null);
            contentPolicy.unregister();
            protocol.unregister();
        });
    }

    getURL(path = '') {
        return this.baseURI.resolve(String(path));
    }

    isOwnURL(url) {
        return typeof url === 'string' && url.startsWith(`${this.origin}/`);
    }

    readPackageFile(path) {
        const uri = Services.io.newURI(path, null, this.rootURI);
        const channel = NetUtil.newChannel({ uri, loadUsingSystemPrincipal: true });
        const stream = typeof channel.open2 === 'function' ? channel.open2() : channel.open();
        try {
            return NetUtil.readInputStreamToString(stream, stream.available(), { charset: 'UTF-8' });
        } finally {
            stream.close();
        }
    }

    /**************************************************************************/

    // _locales/<locale>/messages.json, Chrome/Firefox lookup rules: the UI
    // locale with its region, then without, then default_locale.

    loadLocales() {
        const uiLocale = getUILocale();
        const defaultLocale = this.manifest.default_locale || 'en';
        const [ language, region ] = uiLocale.split(/[-_]/);
        const candidates = region !== undefined
            ? [ `${language}_${region.toUpperCase()}`, language ]
            : [ language ];
        let selected = defaultLocale;
        let messages = null;
        for ( const candidate of candidates ) {
            messages = this.readLocale(candidate);
            if ( messages !== null ) {
                selected = candidate;
                break;
            }
        }
        const defaults = this.readLocale(defaultLocale) || new Map();
        return {
            uiLocale,
            selected,
            rtl: RTL_LANGUAGES.has(language),
            messages: messages || defaults,
            defaults,
        };
    }

    readLocale(locale) {
        let json;
        try {
            json = JSON.parse(this.readPackageFile(`_locales/${locale}/messages.json`));
        } catch {
            return null;
        }
        const out = new Map();
        for ( const [ key, entry ] of Object.entries(json) ) {
            let message = entry.message;
            if ( entry.placeholders instanceof Object ) {
                const placeholders = new Map();
                for ( const [ name, placeholder ] of Object.entries(entry.placeholders) ) {
                    placeholders.set(name.toLowerCase(), placeholder.content);
                }
                message = message.replace(/\$([A-Za-z0-9@_]+)\$/g, (match, name) => {
                    const content = placeholders.get(name.toLowerCase());
                    return content !== undefined ? content : match;
                });
            }
            out.set(key.toLowerCase(), message);
        }
        return out;
    }

    localize(name, substitutions) {
        const key = String(name).toLowerCase();
        const { rtl } = this.locales;
        switch ( key ) {
        case '@@ui_locale': return this.locales.uiLocale.replace(/-/g, '_');
        case '@@bidi_dir': return rtl ? 'rtl' : 'ltr';
        case '@@bidi_reversed_dir': return rtl ? 'ltr' : 'rtl';
        case '@@bidi_start_edge': return rtl ? 'right' : 'left';
        case '@@bidi_end_edge': return rtl ? 'left' : 'right';
        case '@@extension_id': return this.uuid;
        }
        let message = this.locales.messages.get(key);
        if ( message === undefined ) {
            message = this.locales.defaults.get(key);
        }
        if ( message === undefined ) { return ''; }
        const values = substitutions === undefined || substitutions === null
            ? []
            : [].concat(substitutions).map(String);
        // $1..$n are substitutions; in a run of `$`, the first one is dropped.
        return message.replace(/\$(?:([1-9]\d*)|(\$+))/g, (match, index, dollars) => {
            if ( index === undefined ) { return dollars; }
            const i = parseInt(index, 10) - 1;
            return i < values.length ? values[i] : '';
        });
    }

    localizeString(s) {
        return String(s).replace(/__MSG_([A-Za-z0-9@_]+?)__/g, (match, name) =>
            this.localize(name)
        );
    }

    localizedManifest() {
        if ( this.manifestLocalized === undefined ) {
            this.manifestLocalized = JSON.parse(this.localizeString(JSON.stringify(this.manifest)));
        }
        return this.manifestLocalized;
    }

    /**************************************************************************/

    // The API modules' trees merged into one; a later module's members
    // replace an earlier one's. Namespaces are the plain objects: API
    // members are EventManagers, PageValues, or tagged with a symbol.
    // Content scripts get the trees of the modules with a buildContent().
    buildAPI(context) {
        const builder = context.isContentScript ? 'buildContent' : 'build';
        const isNamespace = v => v !== null && typeof v === 'object' &&
            Array.isArray(v) === false &&
            v instanceof EventManager === false &&
            v instanceof PageValue === false &&
            Object.getOwnPropertySymbols(v).length === 0;
        const merge = (target, source) => {
            for ( const [ key, value ] of Object.entries(source) ) {
                if ( isNamespace(value) && isNamespace(target[key]) ) {
                    target[key] = merge(Object.assign({}, target[key]), value);
                } else {
                    target[key] = value;
                }
            }
            return target;
        };
        return this.apiModules
            .filter(module => typeof module[builder] === 'function')
            .reduce((tree, module) => merge(tree, module[builder](context)), {});
    }

    // Extension pages get the API before any of their scripts runs.

    observe(subject, topic) {
        switch ( topic ) {
        case 'document-element-inserted':
            this.onDocumentElementInserted(subject);
            break;
        case 'inner-window-destroyed':
            this.unloadContext(subject.QueryInterface(Ci.nsISupportsPRUint64).data);
            break;
        default:
            break;
        }
    }

    onDocumentElementInserted(doc) {
        const win = doc.defaultView;
        if ( win === null ) { return; }
        if ( this.isOwnURL(doc.documentURI) === false ) { return; }
        if ( doc.nodePrincipal.originNoSuffix !== this.origin ) { return; }
        const viewType = this.background !== null && this.background.isWindow(win)
            ? 'background'
            : 'tab';
        const context = new Context(this, win, viewType);
        this.contexts.set(context.innerWindowID, context);
        // An unload listener also keeps the page out of the bfcache, so a
        // context is never left half-alive behind a navigation.
        win.addEventListener('unload', ( ) => {
            this.unloadContext(context.innerWindowID);
        }, { once: true });
        try {
            injectAPI(context, this.buildAPI(context));
        } catch (ex) {
            Cu.reportError(ex);
            return;
        }
        // runtime.onInstalled/onStartup: once, not again after a restart;
        // then the pages a stopped runtime left (reloadOrphanPages()).
        if ( viewType === 'background' && this.backgroundLoads++ === 0 ) {
            win.addEventListener('load', ( ) => {
                this.coreAPIs.onBackgroundLoaded(this.startupReason);
                this.reloadOrphanPages();
            }, { once: true });
        }
    }

    unloadContext(innerWindowID) {
        const context = this.contexts.get(innerWindowID);
        if ( context === undefined ) { return; }
        this.contexts.delete(innerWindowID);
        context.unload();
    }
};
