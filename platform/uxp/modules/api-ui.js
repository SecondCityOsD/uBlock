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

// The extension's parts of the browser's own UI: browserAction (toolbar
// button, its badge and its popup), menus (the content area's context menu),
// commands (keyboard shortcuts) and the options page (the Add-ons Manager's
// Options button, runtime.openOptionsPage()).
//
// Pale Moon has the classic toolbox: the button goes into the toolbar
// palette, and onto the toolbar whose persisted `currentset` names it (on
// first run, the navigation bar); its popup opens in an arrow panel.
// Basilisk has CustomizableUI: the button is a `view` widget whose panelview
// hosts the popup, as with Firefox 52's own browserAction. Every name given
// to the browser's UI starts with NAME_PREFIX (Extension.jsm): legacy uBO
// 1.16 may be installed beside the fork, with buttons, menus and keys of
// its own.
//
// Loaded into Extension.jsm's global (see there).

/* global Cc, Ci, Cu, Services, dispatch, windowUtilsOf, outerWindowIdOf, logMessage,
          MatchPattern, EventManager, ExtensionError, apiSync, apiAsync,
          NAME_PREFIX, PREF_BRANCH, hasTabs, recentBrowserWindow */
/* exported createUIAPIs, forgetBrowserUI */

'use strict';

var { createUIAPIs, forgetBrowserUI } = (( ) => {

const XUL_NS = 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const BROWSER_URL = 'chrome://browser/content/browser.xul';
const BUTTON_ID = `${NAME_PREFIX}-button`;
// The prefix is Firefox 52's for browserAction views: Basilisk's styles
// give those views up to 800 pixels and no padding, 360 to other views.
const BASILISK_VIEW_ID = `PanelUI-webext-${BUTTON_ID}-view`;
const POPUP_PANEL_MARK = `${NAME_PREFIX}-popup`;
const POPUP_BROWSER_CLASS = `${NAME_PREFIX}-popup-browser`;
const PREF_BUTTON_PLACED = `${PREF_BRANCH}toolbarButtonPlaced`;
const PREF_SHORTCUTS = `${PREF_BRANCH}shortcuts`;
const POPUP_MAX_WIDTH = 800;
const POPUP_MAX_HEIGHT = 600;
const MENU_MARK = `data-${NAME_PREFIX}-menu`;
const KEYSET_ID = `${NAME_PREFIX}-commands`;
// The button's binding, in the package beside this file: the toolkit's
// badged button, its badge on the corner of the icon the button names.
const BUTTON_BINDING_URL = `chrome://${NAME_PREFIX}/content/uxp/badged-button.xml#toolbarbutton-badged`;
// browserAction.setBadgePosition()'s corners; the toolkit's is the default.
const BADGE_POSITIONS = new Set([ 'top-left', 'top-right', 'bottom-left', 'bottom-right' ]);
const BADGE_POSITION_DEFAULT = 'top-right';
const BADGE_SIDES = [ 'top', 'bottom', 'left', 'right' ];
// The CSS properties the runtime sets on its button and panel.
const cssProperty = name => `--${NAME_PREFIX}-${name}`;
const XPI_PROVIDER_URL = 'resource://gre/modules/addons/XPIProvider.jsm';
const { AUTHOR_SHEET } = Ci.nsIDOMWindowUtils;
const { AddonManager } = Cu.import('resource://gre/modules/AddonManager.jsm', {});

let CustomizableUI = null;
try {
    ({ CustomizableUI } = Cu.import('resource:///modules/CustomizableUI.jsm', {}));
} catch {
}

const hasOwn = (o, key) => Object.prototype.hasOwnProperty.call(o, key);

/******************************************************************************/

// Colors as browserAction takes them -- a CSS color, or [r, g, b, a] -- and
// as it returns them, [r, g, b, a].

let colorContext = null;

const cssColorOf = function(color) {
    if ( typeof color === 'string' ) { return color; }
    if (
        Array.isArray(color) && color.length === 4 &&
        color.every(c => Number.isInteger(c) && c >= 0 && c <= 255)
    ) {
        return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${color[3] / 255})`;
    }
    throw new ExtensionError(`Invalid color: ${JSON.stringify(color)}`);
};

const rgbaOf = function(css) {
    if ( colorContext === null ) {
        colorContext = Services.appShell.hiddenDOMWindow.document
            .createElementNS(HTML_NS, 'canvas')
            .getContext('2d');
    }
    colorContext.fillStyle = '#000000';
    colorContext.fillStyle = css;
    // Serialized as "#rrggbb", or "rgba(r, g, b, a)" when not opaque.
    const value = colorContext.fillStyle;
    if ( value.startsWith('#') ) {
        return [ 1, 3, 5 ].map(i => parseInt(value.slice(i, i + 2), 16)).concat(255);
    }
    const [ r, g, b, a ] = value.slice(value.indexOf('(') + 1, -1).split(',').map(parseFloat);
    return [ r, g, b, Math.round(a * 255) ];
};

/******************************************************************************/

// Icons: size -> URL, from a path or paths by size, resolved against the
// caller's URL. Extension and data: images only.

const iconSetOf = function(extension, paths, baseURL) {
    const entries = typeof paths === 'string'
        ? [ [ '16', paths ] ]
        : paths !== null && typeof paths === 'object' ? Object.entries(paths) : [];
    const out = [];
    for ( const [ size, path ] of entries ) {
        const n = parseInt(size, 10);
        if ( (n > 0) === false || typeof path !== 'string' ) { continue; }
        let url = '';
        try {
            url = Services.io.newURI(path, null, Services.io.newURI(baseURL, null, null)).spec;
        } catch {
        }
        if ( extension.isOwnURL(url) || url.startsWith('data:image/') ) {
            out.push([ n, url ]);
        }
    }
    if ( out.length === 0 ) {
        throw new ExtensionError(`Invalid icon path: ${JSON.stringify(paths)}`);
    }
    return new Map(out.sort((a, b) => a[0] - b[0]));
};

// The icon for `size` CSS pixels on the window's display: the smallest
// with enough device pixels, else the largest.
const iconURLFor = function(icons, size, win) {
    const wanted = size * (win.devicePixelRatio || 1);
    let url = '';
    for ( const [ n, candidate ] of icons ) {
        url = candidate;
        if ( n >= wanted ) { break; }
    }
    return url;
};

const cssURL = url => `url("${url.replace(/"/g, '%22')}")`;

// Pages set by setPopup(), relative to the caller: the extension's own.
const ownURLOf = function(extension, path, baseURL) {
    let url = '';
    try {
        url = Services.io.newURI(path, null, Services.io.newURI(baseURL, null, null)).spec;
    } catch {
    }
    if ( extension.isOwnURL(url) === false ) {
        throw new ExtensionError(`Not an extension page: ${path}`);
    }
    return url;
};

/******************************************************************************/

// The panel a node is in, or null.
const panelOf = function(node) {
    for ( let n = node; n !== null; n = n.parentNode ) {
        if ( n.localName === 'panel' ) { return n; }
    }
    return null;
};

// The browser's panel arrow (chrome://global/skin/arrow/panelarrow-*.svg,
// the same in Pale Moon and Basilisk), filled with `color`.
const arrowImageOf = function(color, vertical) {
    const svg = vertical
        ? '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10">' +
          '<path d="M 0,10 L 10,0 20,10 z" fill="hsla(210,4%,10%,.2)"/>' +
          `<path d="M 1,10 L 10,1 19,10 z" fill="${color}"/></svg>`
        : '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20">' +
          '<path d="M 10,0 L 0,10 10,20 z" fill="hsla(210,4%,10%,.2)"/>' +
          `<path d="M 10,1 L 1,10 10,19 z" fill="${color}"/></svg>`;
    return cssURL(`data:image/svg+xml,${encodeURIComponent(svg)}`);
};

// A panel showing a popup has no padding, and the page's background color
// (as in Firefox): no frame of the browser's own color around the page, an
// arrow of the page's color. Before the page loads, the browser's colors.
const POPUP_PANEL_STYLE = `
panel[${POPUP_PANEL_MARK}] > .panel-arrowcontainer > .panel-arrowcontent {
    padding: 0 !important;
    background: var(${cssProperty('popup-background')}, -moz-field) !important;
}
panel[${POPUP_PANEL_MARK}] .panel-arrow[side="top"],
panel[${POPUP_PANEL_MARK}] .panel-arrow[side="bottom"] {
    list-style-image: var(${cssProperty('popup-arrow-vertical')},
        url("chrome://global/skin/arrow/panelarrow-vertical.svg")) !important;
}
panel[${POPUP_PANEL_MARK}] .panel-arrow[side="left"],
panel[${POPUP_PANEL_MARK}] .panel-arrow[side="right"] {
    list-style-image: var(${cssProperty('popup-arrow-horizontal')},
        url("chrome://global/skin/arrow/panelarrow-horizontal.svg")) !important;
}`;

const POPUP_PANEL_PROPERTIES = [
    cssProperty('popup-background'),
    cssProperty('popup-arrow-vertical'),
    cssProperty('popup-arrow-horizontal'),
];

// What a panel adds to the height of a popup in it: its arrow, and the edges
// of all that is around the popup. Added up, not measured as what the panel
// is higher than the popup: a panel cut off at the end of the screen tells
// nothing, nor does one still zooming in as it opens.
const VERTICAL_EDGES = [
    'padding-top', 'padding-bottom', 'border-top-width', 'border-bottom-width',
];
const VERTICAL_MARGINS = [ 'margin-top', 'margin-bottom' ];

const panelFrameHeight = function(browser, panel) {
    const { document, getComputedStyle } = browser.ownerGlobal;
    const domUtils = Cc['@mozilla.org/inspector/dom-utils;1'].getService(Ci.inIDOMUtils);
    const sum = (node, names) => {
        const style = getComputedStyle(node);
        return names.reduce((total, name) =>
            total + (parseFloat(style.getPropertyValue(name)) || 0), 0);
    };
    let height = sum(panel, VERTICAL_EDGES);
    const parentOf = node => domUtils.getParentForNode(node, true);
    for ( let node = parentOf(browser); node !== null && node !== panel; node = parentOf(node) ) {
        height += sum(node, VERTICAL_EDGES) + sum(node, VERTICAL_MARGINS);
    }
    const arrow = document.getAnonymousElementByAttribute(panel, 'class', 'panel-arrowbox');
    if ( arrow !== null ) {
        height += arrow.boxObject.height + sum(arrow, VERTICAL_MARGINS);
    }
    return height;
};

// A popup page in a content <browser>, sized to its content (at most 800 by
// 600, as in Firefox, and no higher than the screen has room for: a page
// which needs more scrolls). It may close itself with window.close().
//
// `fitted`: the popup is as wide as its container, which the browser sizes
// (Basilisk's menu panel, as with Firefox 52's popups there), and the page
// is laid out for that width; else it is as wide as its page needs.

const PopupView = class {
    constructor(container, url, onClose, fitted = false) {
        const browser = container.ownerDocument.createElementNS(XUL_NS, 'browser');
        const attributes = {
            type: 'content',
            disableglobalhistory: 'true',
            disablehistory: 'true',
            transparent: 'true',
            tooltip: 'aHTMLTooltip',
            class: POPUP_BROWSER_CLASS,
            src: url,
        };
        for ( const [ name, value ] of Object.entries(attributes) ) {
            browser.setAttribute(name, value);
        }
        // Wide at first: popup-fenix picks its layout from the width it
        // gets (its two panes side by side, or one above the other); then
        // shrunk to fit (see resize()).
        if ( fitted === false ) {
            browser.style.width = `${POPUP_MAX_WIDTH}px`;
        }
        browser.style.height = '1px';
        this.browser = browser;
        this.onClose = onClose;
        this.fitted = fitted;
        this.observer = null;
        this.resizePending = false;
        this.measuring = false;
        // The panel given the page's colors, and those colors.
        this.panel = null;
        this.color = '';
        for ( const type of PopupView.EVENTS ) {
            browser.addEventListener(type, this, true);
        }
        container.appendChild(browser);
        this.paintPanel();
    }

    handleEvent(event) {
        const { browser } = this;
        switch ( event.type ) {
        case 'DOMWindowClose':
            // Cancelled, or the browser window itself would close.
            event.preventDefault();
            event.stopPropagation();
            this.onClose();
            break;
        case 'DOMContentLoaded': {
            if ( event.target !== browser.contentDocument ) { break; }
            const win = browser.contentWindow;
            windowUtilsOf(win).allowScriptsToClose();
            this.observer = new win.MutationObserver(( ) => { this.resizeSoon(); });
            this.observer.observe(event.target, {
                attributes: true,
                characterData: true,
                childList: true,
                subtree: true,
            });
            this.resizeSoon();
            break;
        }
        default:
            // Laid out without a height, then with the largest it may have,
            // the page has other sizes than the one it ends up with: were
            // the events for those to measure it again, it would never end.
            if ( this.measuring ) { break; }
            this.resizeSoon();
            break;
        }
    }

    resizeSoon() {
        if ( this.resizePending ) { return; }
        this.resizePending = true;
        dispatch(( ) => {
            this.resizePending = false;
            this.resize();
        });
    }

    // The document's preferred size within the largest a popup may be --
    // fitted, the height it needs at the width it has -- measured as Firefox
    // measures its popups (in device pixels).
    resize() {
        const { browser } = this;
        if ( browser === null ) { return; }
        // First, as the panel's padding goes with it.
        this.paintPanel();
        const maxWidth = this.fitted
            ? Math.floor(browser.getBoundingClientRect().width)
            : POPUP_MAX_WIDTH;
        const maxHeight = Math.min(this.heightOnScreen(), POPUP_MAX_HEIGHT);
        // Not laid out yet: a later event comes.
        if ( maxWidth < 1 || maxHeight < 1 ) { return; }
        const width = {};
        const height = {};
        let ratio = 1;
        this.measuring = true;
        try {
            const { docShell } = browser;
            ratio = browser.contentWindow.devicePixelRatio || 1;
            docShell.contentViewer.getContentSizeConstrained(
                maxWidth * ratio,
                maxHeight * ratio,
                width,
                height
            );
            // The page may scroll only if it needs more than it gets: no
            // scrollbar shows for a moment as it grows.
            const { ScrollOrientation_Y, Scrollbar_Auto, Scrollbar_Never } = Ci.nsIScrollable;
            docShell.QueryInterface(Ci.nsIScrollable).setDefaultScrollbarPreferences(
                ScrollOrientation_Y,
                height.value < Math.floor(maxHeight * ratio) ? Scrollbar_Never : Scrollbar_Auto
            );
        } catch {
            return;
        } finally {
            this.measuring = false;
        }
        const size = (value, max) => Math.min(Math.max(Math.ceil(value / ratio), 1), max);
        if ( this.fitted === false ) {
            browser.style.width = `${size(width.value, POPUP_MAX_WIDTH)}px`;
        }
        browser.style.height = `${size(height.value, maxHeight)}px`;
    }

    // The largest height with which the panel fits on the screen, below the
    // button or above it: the browser puts it where there is more room, and
    // cuts off what goes beyond. 0 if the panel is not open yet.
    heightOnScreen() {
        const { browser } = this;
        const panel = panelOf(browser);
        const anchor = panel !== null ? panel.anchorNode : null;
        if ( !anchor ) { return 0; }
        const { mozInnerScreenY, screen } = browser.ownerGlobal;
        const { top, bottom } = anchor.getBoundingClientRect();
        const above = mozInnerScreenY + top - screen.availTop;
        const below = screen.availTop + screen.availHeight - mozInnerScreenY - bottom;
        return Math.floor(Math.max(above, below) - panelFrameHeight(browser, panel));
    }

    // The panel around the page gets POPUP_PANEL_STYLE, then the page's
    // background color once it has one. Not Basilisk's menu panel: there
    // the page is one view among the panel's.
    paintPanel() {
        const panel = panelOf(this.browser);
        if ( panel !== this.panel ) {
            this.unpaintPanel();
            if ( panel === null || panel.id === 'PanelUI-popup' ) { return; }
            panel.setAttribute(POPUP_PANEL_MARK, 'true');
            this.panel = panel;
        }
        if ( this.panel === null ) { return; }
        let color = '';
        try {
            const doc = this.browser.contentDocument;
            color = doc.defaultView.getComputedStyle(doc.body).backgroundColor;
        } catch {
        }
        // Opaque colors only: the panel shows what is beneath a transparent
        // page.
        if ( /^rgb\(/.test(color) === false || color === this.color ) { return; }
        this.color = color;
        const { style } = this.panel;
        style.setProperty(POPUP_PANEL_PROPERTIES[0], color);
        style.setProperty(POPUP_PANEL_PROPERTIES[1], arrowImageOf(color, true));
        style.setProperty(POPUP_PANEL_PROPERTIES[2], arrowImageOf(color, false));
    }

    // Pale Moon's panel stays, for the next popup.
    unpaintPanel() {
        const { panel } = this;
        if ( panel === null ) { return; }
        this.panel = null;
        this.color = '';
        panel.removeAttribute(POPUP_PANEL_MARK);
        for ( const name of POPUP_PANEL_PROPERTIES ) {
            panel.style.removeProperty(name);
        }
    }

    destroy() {
        const { browser } = this;
        if ( browser === null ) { return; }
        this.unpaintPanel();
        this.browser = null;
        if ( this.observer !== null ) {
            try {
                this.observer.disconnect();
            } catch {
            }
            this.observer = null;
        }
        for ( const type of PopupView.EVENTS ) {
            browser.removeEventListener(type, this, true);
        }
        browser.remove();
    }
};
PopupView.EVENTS = [ 'DOMWindowClose', 'DOMContentLoaded', 'load', 'MozScrolledAreaChanged' ];

/******************************************************************************/

// Pale Moon: a palette toolbar button, and an arrow panel for the popup.
//
// Its Customize Toolbar dialog is a window of its own, whose palette shows
// copies of the palette's buttons: ours keeps its icon properties (set on
// the element, see BrowserAction.renderWindow()), but the browser window's
// style sheet is not there to apply them, and Pale Moon's toolbar image
// strip showed whole instead. The dialog gets a sheet of its own, without the
// badge: a page's count means nothing there.

const CUSTOMIZE_DIALOG_URL = 'chrome://global/content/customizeToolbar.xul';

// A toolbar's `currentset` names these by kind: their elements' local names.
const TOOLBAR_SPECIAL_ITEMS = new Map([
    [ 'spacer', 'toolbarspacer' ],
    [ 'separator', 'toolbarseparator' ],
    [ 'spring', 'toolbarspring' ],
]);

// Legacy uBO's button (1.16.x), on Pale Moon.
const LEGACY_BUTTON_ID = 'uBlock0-legacy-button';

// The items a toolbar's `currentset` names: as persisted, else those it has.
const itemsOf = toolbar =>
    (toolbar.getAttribute('currentset') || toolbar.currentSet || '')
        .split(/\s*,\s*/)
        .filter(id => id !== '' && id !== '__empty');

// A toolbar which the user made. Pale Moon makes those anew in each window,
// from what it has saved on the toolbox's <toolbarset>, an attribute each
// (`toolbar1`, `toolbar2`...): "Name|collapsed-false|items", before 27.2
// "Name:items". See toolbar.xml and customizeToolbar.js there.
const isCustomToolbar = toolbar => toolbar.hasAttribute('customindex');
const SAVED_TOOLBAR = /^toolbar\d+$/;

const savedToolbarOf = value => {
    const separator = value.includes('|') ? '|' : ':';
    const at = value.lastIndexOf(separator) + 1;
    return {
        name: value.slice(0, value.indexOf(separator)),
        items: value.slice(at),
        withItems: items => `${value.slice(0, at)}${items}`,
    };
};

// Not one hidden, nor a menu bar which shows only while Alt is pressed.
const isToolbarShown = toolbar => {
    if ( toolbar.getAttribute('autohide') === 'true' ) { return false; }
    const style = toolbar.ownerDocument.defaultView.getComputedStyle(toolbar);
    return style.display !== 'none' && style.visibility === 'visible';
};

// The icon where the toolbar's icons are large: 24 pixels, as legacy uBO's.
// The toolbar tells, not the toolbox: the default theme, whose own icons are
// 18 pixels at either size, sets the navigation bar's `iconsize` to small
// even when the toolbox's is large.
const largeIconStyleOf = id => `
toolbar[iconsize="large"] #${id} {
    list-style-image: var(${cssProperty('icon-large')}) !important;
}
toolbar[iconsize="large"] #${id} > .toolbarbutton-badge-stack > .toolbarbutton-icon {
    width: 24px;
    height: 24px;
}`;

const customizeDialogStyleOf = id => `
#${id} {
    list-style-image: var(${cssProperty('icon')}) !important;
    -moz-image-region: auto !important;
}
#${id} .toolbarbutton-icon {
    width: 16px;
    height: 16px;
}
#${id} .toolbarbutton-badge {
    display: none !important;
}`;

const PaleMoonButton = class {
    constructor(action) {
        this.action = action;
        this.id = BUTTON_ID;
        this.panelId = `${this.id}-panel`;
        this.style = largeIconStyleOf(this.id);
        this.buttons = new WeakMap();
        this.views = new WeakMap();
        this.dialogStyleURI = `data:text/css;charset=utf-8,${
            encodeURIComponent(customizeDialogStyleOf(this.id))
        }`;
        // Open Customize Toolbar dialogs, which have the sheet.
        this.dialogs = new Set();
        // While the windows open at the first run get the button.
        this.isFirstRun = false;
        // Meanwhile: the toolbar 1.78.2 had it on, see takeMisplacedId().
        this.misplacedId = '';
    }

    start() {
        Services.ww.registerNotification(this);
    }

    stop() {
        Services.ww.unregisterNotification(this);
        for ( const dialog of this.dialogs ) {
            try {
                windowUtilsOf(dialog).removeSheetUsingURIString(this.dialogStyleURI, AUTHOR_SHEET);
            } catch {
            }
        }
        this.dialogs.clear();
    }

    // A window opened: a Customize Toolbar dialog gets the sheet once its
    // document is there, before its palette is built (at its load).
    observe(win, topic) {
        if ( topic !== 'domwindowopened' ) { return; }
        win.addEventListener('DOMContentLoaded', ( ) => {
            if ( win.location.href !== CUSTOMIZE_DIALOG_URL ) { return; }
            windowUtilsOf(win).loadSheetUsingURIString(this.dialogStyleURI, AUTHOR_SHEET);
            this.dialogs.add(win);
            win.addEventListener('unload', ( ) => { this.dialogs.delete(win); }, { once: true });
        }, { once: true });
    }

    attachWindow(win) {
        const doc = win.document;
        const toolbox = doc.getElementById('navigator-toolbox');
        if ( toolbox === null || !toolbox.palette || this.buttons.has(win) ) { return; }
        const button = doc.createElementNS(XUL_NS, 'toolbarbutton');
        button.id = this.id;
        button.setAttribute('class', 'toolbarbutton-1 chromeclass-toolbar-additional badged-button');
        button.setAttribute('removable', 'true');
        button.addEventListener('command', this);
        toolbox.palette.appendChild(button);
        this.buttons.set(win, button);
        this.place(doc, toolbox);
        const panel = doc.createElementNS(XUL_NS, 'panel');
        panel.id = this.panelId;
        panel.setAttribute('type', 'arrow');
        panel.addEventListener('popuphidden', this);
        doc.getElementById('mainPopupSet').appendChild(panel);
    }

    // Onto the toolbar whose persisted `currentset` names the button, where
    // it names it. On first run, one which the user sees: where legacy uBO
    // has or had its button, else at the end of the navigation bar, else of
    // the first toolbar shown. On a hidden one, the button is nowhere to be
    // found, the Customize Toolbar dialog's palette included.
    place(doc, toolbox) {
        const isUsable = toolbar => typeof toolbar.insertItem === 'function';
        const own = Array.from(toolbox.children).filter(child => child.localName === 'toolbar');
        const toolbars = Array.from(toolbox.externalToolbars || []).concat(own).filter(isUsable);
        const misplacedId = this.takeMisplacedId(toolbars);
        for ( const toolbar of toolbars ) {
            const index = itemsOf(toolbar).indexOf(this.id);
            if ( index === -1 ) { continue; }
            toolbar.insertItem(this.id, this.itemAfter(toolbar, index));
            return;
        }
        let placed = false;
        try {
            placed = Services.prefs.getBoolPref(PREF_BUTTON_PLACED);
        } catch {
        }
        if ( placed && this.isFirstRun === false && misplacedId === '' ) { return; }
        const navbar = doc.getElementById('nav-bar');
        if ( navbar === null || isUsable(navbar) === false ) { return; }
        if ( this.isFirstRun === false ) {
            this.isFirstRun = true;
            this.misplacedId = misplacedId;
            dispatch(( ) => {
                this.isFirstRun = false;
                this.misplacedId = '';
            });
        }
        let toolbar = navbar;
        let index = -1;
        // A window without toolbars (a site's popup) tells nothing.
        if ( doc.defaultView.toolbar.visible ) {
            const shown = [ navbar, ...own, ...toolbars ].filter(bar =>
                isUsable(bar) && isToolbarShown(bar)
            );
            const misplaced = shown.find(bar => bar.id === this.misplacedId);
            const legacy = shown.find(bar => itemsOf(bar).includes(LEGACY_BUTTON_ID));
            toolbar = misplaced || legacy || shown[0] || navbar;
            index = itemsOf(toolbar).indexOf(LEGACY_BUTTON_ID);
        }
        // The items as persisted, not `currentSet`: the places of the buttons
        // of add-ons disabled now stay theirs.
        const items = itemsOf(toolbar);
        toolbar.insertItem(this.id, index !== -1 ? this.itemAfter(toolbar, index) : null);
        items.splice(index !== -1 ? index + 1 : items.length, 0, this.id);
        this.saveItems(toolbar, toolbox, items.join());
        Services.prefs.setBoolPref(PREF_BUTTON_PLACED, true);
    }

    // For the windows to come and the next start.
    saveItems(toolbar, toolbox, items) {
        const doc = toolbar.ownerDocument;
        toolbar.setAttribute('currentset', items);
        if ( isCustomToolbar(toolbar) === false ) {
            doc.persist(toolbar.id, 'currentset');
            return;
        }
        // By name, which Pale Moon keeps unique: its numbers change as
        // toolbars are removed.
        const { toolbarset } = toolbox;
        if ( !toolbarset ) { return; }
        for ( const { name, value } of Array.from(toolbarset.attributes) ) {
            if ( SAVED_TOOLBAR.test(name) === false ) { continue; }
            const saved = savedToolbarOf(value);
            if ( saved.name !== toolbar.getAttribute('toolbarname') ) { continue; }
            toolbarset.setAttribute(name, saved.withItems(items));
            doc.persist(toolbarset.id, name);
        }
    }

    // 1.78.2 saved the button's first place on a custom toolbar in that
    // toolbar's own `currentset`, which Pale Moon does not read: the button
    // was gone at the next start. The ID of the toolbar it was on, or ''.
    // Only once, as the button may be taken off on purpose later.
    takeMisplacedId(toolbars) {
        const store = Cc['@mozilla.org/xul/xulstore;1'].getService(Ci.nsIXULStore);
        let found = '';
        for ( const { id } of toolbars.filter(isCustomToolbar) ) {
            const items = store.getValue(BROWSER_URL, id, 'currentset');
            if ( items === '' ) { continue; }
            store.removeValue(BROWSER_URL, id, 'currentset');
            if ( items.split(/\s*,\s*/).includes(this.id) ) { found = id; }
        }
        return found;
    }

    // The first item which a toolbar has, of those its `currentset` names
    // after the index-th; null if there is none.
    itemAfter(toolbar, index) {
        const items = itemsOf(toolbar);
        // `currentset` names spaces, separators and flexible spaces by
        // their kind ("spacer", "separator", "spring"), not by their IDs,
        // made up as the toolbar is built: the nth of a kind there is the
        // toolbar's nth element of that kind.
        const kindsSeen = new Map();
        for ( let i = 0; i < items.length; i++ ) {
            const id = items[i];
            const kind = TOOLBAR_SPECIAL_ITEMS.get(id);
            let nth = 0;
            if ( kind !== undefined ) {
                nth = kindsSeen.get(id) || 0;
                kindsSeen.set(id, nth + 1);
            }
            if ( i <= index ) { continue; }
            const node = kind !== undefined
                ? Array.from(toolbar.children).filter(n => n.localName === kind)[nth]
                : toolbar.ownerDocument.getElementById(id);
            if ( node && node.parentNode === toolbar ) { return node; }
        }
        return null;
    }

    // The button's place stays in `currentset`, for the next start.
    detachWindow(win) {
        const view = this.views.get(win);
        if ( view !== undefined ) {
            view.destroy();
            this.views.delete(win);
        }
        const button = this.buttons.get(win);
        if ( button !== undefined ) {
            button.removeEventListener('command', this);
            button.remove();
            this.buttons.delete(win);
        }
        const panel = win.document.getElementById(this.panelId);
        if ( panel !== null ) {
            panel.removeEventListener('popuphidden', this);
            panel.remove();
        }
    }

    nodeIn(win) {
        return this.buttons.get(win) || null;
    }

    handleEvent(event) {
        const win = event.currentTarget.ownerGlobal;
        if ( event.type === 'command' ) {
            this.action.activate(win);
            return;
        }
        // popuphidden, of the panel itself.
        if ( event.target !== event.currentTarget ) { return; }
        const view = this.views.get(win);
        if ( view !== undefined ) {
            view.destroy();
            this.views.delete(win);
        }
    }

    trigger(win) {
        this.action.activate(win);
    }

    // Opens the popup, or closes it if open.
    showPopup(win, url) {
        const panel = win.document.getElementById(this.panelId);
        if ( panel === null ) { return; }
        if ( panel.state === 'open' || panel.state === 'showing' ) {
            panel.hidePopup();
            return;
        }
        const previous = this.views.get(win);
        if ( previous !== undefined ) { previous.destroy(); }
        this.views.set(win, new PopupView(panel, url, ( ) => { panel.hidePopup(); }));
        const button = this.buttons.get(win);
        const anchor = button && button.getBoundingClientRect().width !== 0
            ? button
            : win.document.getElementById('nav-bar');
        panel.openPopup(anchor, 'bottomcenter topright', 0, 0, false, false);
    }
};

/******************************************************************************/

// Basilisk: a CustomizableUI `view` widget; its panelview hosts the popup.

const BasiliskButton = class {
    constructor(action) {
        this.action = action;
        this.id = BUTTON_ID;
        this.viewId = BASILISK_VIEW_ID;
        this.style = '';
        // Each window's panelview, and the popup each panelview shows.
        // While shown, the panelview is in a panel's anonymous content,
        // where getElementById() does not find it.
        this.viewNodes = new WeakMap();
        this.views = new WeakMap();
    }

    start() {
        const { action } = this;
        CustomizableUI.createWidget({
            id: this.id,
            viewId: this.viewId,
            type: 'view',
            removable: true,
            label: action.defaults.title,
            tooltiptext: action.defaults.title,
            defaultArea: CustomizableUI.AREA_NAVBAR,
            onBeforeCreated: doc => {
                const view = doc.createElementNS(XUL_NS, 'panelview');
                view.id = this.viewId;
                view.setAttribute('flex', '1');
                doc.getElementById('PanelUI-multiView').appendChild(view);
                this.viewNodes.set(doc.defaultView, view);
            },
            // Rendered with the node given: looking it up from here would
            // build it again.
            onCreated: node => {
                node.classList.add('badged-button');
                action.renderWindow(node.ownerGlobal, node);
            },
            onViewShowing: event => { this.onViewShowing(event); },
            onViewHiding: event => { this.onViewHiding(event); },
        });
    }

    // A popup still shown goes first, with its panel.
    stop() {
        CustomizableUI.destroyWidget(this.id);
        for ( const win of this.action.ui.tracker.windows ) {
            const node = this.viewNodes.get(win);
            if ( node === undefined ) { continue; }
            this.viewNodes.delete(win);
            const view = this.views.get(node);
            if ( view !== undefined ) {
                view.destroy();
                this.views.delete(node);
            }
            const panel = panelOf(node);
            if ( panel !== null && panel.state !== 'closed' && typeof panel.hidePopup === 'function' ) {
                panel.hidePopup();
            }
            node.remove();
        }
    }

    attachWindow() {
    }

    detachWindow() {
    }

    nodeIn(win) {
        const widget = CustomizableUI.getWidget(this.id);
        return widget ? widget.forWindow(win).node || null : null;
    }

    onViewShowing(event) {
        const view = event.target;
        const win = view.ownerGlobal;
        const url = this.action.popupFor(win);
        if ( url === '' ) {
            event.preventDefault();
            this.action.clicked(win);
            return;
        }
        const previous = this.views.get(view);
        if ( previous !== undefined ) { previous.destroy(); }
        this.views.set(view, new PopupView(view, url, ( ) => {
            CustomizableUI.hidePanelForNode(view);
        }, this.inMenuPanel(view)));
    }

    // The menu panel sizes its subviews (a popup there is fitted to its
    // view, as with Firefox 52's); a popup elsewhere is as wide as it needs.
    inMenuPanel(view) {
        const panel = panelOf(view);
        return panel !== null && panel.id === 'PanelUI-popup';
    }

    onViewHiding(event) {
        const view = this.views.get(event.target);
        if ( view === undefined ) { return; }
        view.destroy();
        this.views.delete(event.target);
    }

    // As a click: CustomizableUI shows the view wherever the button is.
    trigger(win) {
        const group = CustomizableUI.getWidget(this.id);
        const node = this.nodeIn(win);
        if ( !group || node === null ) { return; }
        const click = ( ) => {
            node.dispatchEvent(new win.CustomEvent('command', { bubbles: true, cancelable: true }));
        };
        if ( group.areaType === CustomizableUI.TYPE_MENU_PANEL ) {
            Promise.resolve(win.PanelUI.show()).then(click);
            return;
        }
        click();
    }
};

/******************************************************************************/

// browserAction: defaults, and per-tab values which a navigation to a new
// document clears (as in Firefox).

const buttonStyleOf = id => `
#${id} {
    list-style-image: var(${cssProperty('icon')}) !important;
    -moz-image-region: auto !important;
}
#${id}[cui-areatype="menu-panel"],
toolbarpaletteitem[place="palette"] > #${id} {
    list-style-image: var(${cssProperty('icon-large')}) !important;
}
toolbar #${id} > .toolbarbutton-badge-stack > .toolbarbutton-icon {
    width: 16px;
    height: 16px;
}
#${id} .toolbarbutton-badge {
    background: var(${cssProperty('badge-background')}) !important;
    color: var(${cssProperty('badge-color')}) !important;
}
#${id} .toolbarbutton-badge[value=""] {
    display: none !important;
}
/* The badge on the corner of the icon the button names (renderWindow()),
   smaller than the toolkit's and inside the button: 2px out of the icon's
   top or bottom, 3px out of its side. The toolkit's, 6px and 8px out, covers
   part of the next button and is cut off where the toolbar is low, as Pale
   Moon's status bar is. The margin on the opposite side is there so that a
   badge wider than the icon does not make the button wider. */
#${id}.badged-button {
    -moz-binding: url("${BUTTON_BINDING_URL}") !important;
}
#${id} .toolbarbutton-badge {
    font-size: 9px !important;
    margin: 0 !important;
    min-width: 0 !important;
    padding: 0 2px !important;
}
#${id}[badgetop] .toolbarbutton-badge {
    margin-top: -2px !important;
}
#${id}[badgebottom] .toolbarbutton-badge {
    margin-bottom: -2px !important;
}
#${id}[badgeleft] .toolbarbutton-badge {
    margin-left: -3px !important;
    margin-right: -30px !important;
}
#${id}[badgeright] .toolbarbutton-badge {
    margin-left: -30px !important;
    margin-right: -3px !important;
}`;

const BrowserAction = class {
    constructor(ui) {
        const { extension } = ui;
        const manifest = extension.localizedManifest();
        const details = manifest.browser_action || {};
        const root = extension.getURL('');
        this.ui = ui;
        this.extension = extension;
        this.manifestDefaults = {
            title: details.default_title || manifest.name,
            icons: iconSetOf(extension, details.default_icon || manifest.icons, root),
            popup: typeof details.default_popup === 'string' && details.default_popup !== ''
                ? ownURLOf(extension, details.default_popup, root)
                : '',
            badgeText: '',
            // Firefox's
            badgeBackgroundColor: 'rgb(217, 0, 0)',
            badgeTextColor: 'rgb(255, 255, 255)',
            enabled: true,
        };
        this.defaults = Object.assign({}, this.manifestDefaults);
        this.tabValues = new Map();
        // The badge's corner, the same for every tab.
        this.badgePosition = BADGE_POSITION_DEFAULT;
        // Whether the button has a tooltip, the same for every tab.
        this.tooltipVisible = true;
        this.onClicked = new EventManager('browserAction.onClicked');
        this.host = CustomizableUI !== null
            ? new BasiliskButton(this)
            : new PaleMoonButton(this);
        this.styleURI = `data:text/css;charset=utf-8,${
            encodeURIComponent(buttonStyleOf(this.host.id) + this.host.style + POPUP_PANEL_STYLE)
        }`;
    }

    start() {
        this.host.start();
    }

    stop() {
        this.host.stop();
    }

    attachWindow(win) {
        windowUtilsOf(win).loadSheetUsingURIString(this.styleURI, AUTHOR_SHEET);
        this.host.attachWindow(win);
        this.renderWindow(win);
    }

    detachWindow(win) {
        this.host.detachWindow(win);
        try {
            windowUtilsOf(win).removeSheetUsingURIString(this.styleURI, AUTHOR_SHEET);
        } catch {
        }
    }

    /**************************************************************************/

    selectedTabIdOf(win) {
        return hasTabs(win) ? this.ui.tracker.getId(win.gBrowser.selectedBrowser) : undefined;
    }

    stateOf(tabId) {
        const values = tabId !== undefined ? this.tabValues.get(tabId) : undefined;
        return values !== undefined ? Object.assign({}, this.defaults, values) : this.defaults;
    }

    // The button shows the state of the window's selected tab. Its label is
    // the extension's own title: the tab's, which uBO ends with the page's
    // count, would show under the icon ("Icons and Text") and in Customize.
    renderWindow(win, node = this.host.nodeIn(win)) {
        if ( node === null || hasTabs(win) === false ) { return; }
        const state = this.stateOf(this.selectedTabIdOf(win));
        node.setAttribute('label', this.manifestDefaults.title);
        if ( this.tooltipVisible ) {
            node.setAttribute('tooltiptext', state.title);
        } else {
            node.removeAttribute('tooltiptext');
        }
        node.setAttribute('badge', state.badgeText);
        if ( state.enabled ) {
            node.removeAttribute('disabled');
        } else {
            node.setAttribute('disabled', 'true');
        }
        const { style } = node;
        style.setProperty(cssProperty('icon'), cssURL(iconURLFor(state.icons, 16, win)));
        style.setProperty(cssProperty('icon-large'), cssURL(iconURLFor(state.icons, 32, win)));
        style.setProperty(cssProperty('badge-background'), state.badgeBackgroundColor);
        style.setProperty(cssProperty('badge-color'), state.badgeTextColor);
        // The badge's corner: its two sides become the badge's stack offsets
        // (badged-button.xml).
        const sides = this.badgePosition.split('-');
        for ( const side of BADGE_SIDES ) {
            if ( sides.includes(side) ) {
                node.setAttribute(`badge${side}`, '0');
            } else {
                node.removeAttribute(`badge${side}`);
            }
        }
    }

    setBadgePosition(position) {
        if ( BADGE_POSITIONS.has(position) === false ) {
            throw new ExtensionError(`Invalid badge position: ${position}`);
        }
        this.badgePosition = position;
        this.refresh();
    }

    setTooltipVisible(visible) {
        if ( typeof visible !== 'boolean' ) {
            throw new ExtensionError(`Invalid tooltip visibility: ${visible}`);
        }
        this.tooltipVisible = visible;
        this.refresh();
    }

    // A change for `tabId` shows where the tab is selected; a change of
    // the defaults, everywhere.
    refresh(tabId) {
        for ( const win of this.ui.tracker.windows ) {
            if ( tabId === undefined || this.selectedTabIdOf(win) === tabId ) {
                this.renderWindow(win);
            }
        }
    }

    onTabNavigated(tabId) {
        if ( this.tabValues.delete(tabId) ) {
            this.refresh(tabId);
        }
    }

    onTabRemoved(tabId) {
        this.tabValues.delete(tabId);
    }

    /**************************************************************************/

    tabIdOf(details) {
        const tabId = details !== null && typeof details === 'object' ? details.tabId : undefined;
        if ( tabId === undefined || tabId === null ) { return undefined; }
        if ( this.ui.tracker.tabById(tabId) === null ) {
            throw new ExtensionError(`Invalid tab ID: ${tabId}`);
        }
        return tabId;
    }

    // A tab's value, or without a tab the default. null removes the tab's
    // value, or restores the manifest's default.
    set(details, key, value) {
        const tabId = this.tabIdOf(details);
        if ( tabId === undefined ) {
            this.defaults[key] = value !== null ? value : this.manifestDefaults[key];
        } else if ( value === null ) {
            const values = this.tabValues.get(tabId);
            if ( values !== undefined ) { delete values[key]; }
        } else {
            let values = this.tabValues.get(tabId);
            if ( values === undefined ) {
                values = {};
                this.tabValues.set(tabId, values);
            }
            values[key] = value;
        }
        this.refresh(tabId);
    }

    get(details, key) {
        return this.stateOf(this.tabIdOf(details))[key];
    }

    popupFor(win) {
        const state = this.stateOf(this.selectedTabIdOf(win));
        return state.enabled ? state.popup : '';
    }

    clicked(win) {
        const tab = this.ui.tracker.convertTab(win.gBrowser.selectedTab);
        this.onClicked.fire(tab, { button: 0, modifiers: [] });
    }

    // What a click on the button does (Pale Moon; on Basilisk,
    // CustomizableUI does it).
    activate(win) {
        const state = this.stateOf(this.selectedTabIdOf(win));
        if ( state.enabled === false ) { return; }
        if ( state.popup === '' ) {
            this.clicked(win);
            return;
        }
        this.host.showPopup(win, state.popup);
    }

    // The button's action from elsewhere: _execute_browser_action,
    // browserAction.openPopup().
    trigger(win) {
        this.host.trigger(win);
    }

    namespace() {
        const { extension } = this;
        const checked = details => {
            if ( details === null || typeof details !== 'object' ) {
                throw new ExtensionError('Missing details');
            }
            return details;
        };
        const setter = (key, valueOf) => apiAsync((context, details) => {
            const value = valueOf(checked(details), context);
            this.set(details, key, value);
        });
        const getter = (key, convert = v => v) => apiAsync((context, details) =>
            convert(this.get(details, key))
        );
        const nullOr = (value, convert) => value === null ? null : convert(value);
        const enabler = enabled => apiAsync((context, tabId) => {
            this.set(tabId === undefined || tabId === null ? {} : { tabId }, 'enabled', enabled);
        });
        return {
            setTitle: setter('title', d => nullOr(d.title, String)),
            getTitle: getter('title'),
            setIcon: setter('icons', (d, context) => {
                if ( d.path === undefined ) {
                    throw new ExtensionError('setIcon: only `path` is supported');
                }
                return iconSetOf(extension, d.path, context.url);
            }),
            setPopup: setter('popup', (d, context) => nullOr(d.popup, popup =>
                popup === '' ? '' : ownURLOf(extension, popup, context.url)
            )),
            getPopup: getter('popup'),
            setBadgeText: setter('badgeText', d => nullOr(d.text, String)),
            getBadgeText: getter('badgeText'),
            setBadgeBackgroundColor: setter('badgeBackgroundColor', d => nullOr(d.color, cssColorOf)),
            getBadgeBackgroundColor: getter('badgeBackgroundColor', rgbaOf),
            setBadgeTextColor: setter('badgeTextColor', d => nullOr(d.color, cssColorOf)),
            getBadgeTextColor: getter('badgeTextColor', rgbaOf),
            // Not Firefox's, where the browser decides: the corner of the
            // icon the badge sits on, for every tab ({ position: 'top-left',
            // 'top-right', 'bottom-left' or 'bottom-right' }).
            setBadgePosition: apiAsync((context, details) => {
                this.setBadgePosition(checked(details).position);
            }),
            getBadgePosition: apiAsync(( ) => this.badgePosition),
            // Not Firefox's either: whether the button has a tooltip, its
            // title, for every tab ({ visible: true or false }).
            setTooltipVisible: apiAsync((context, details) => {
                this.setTooltipVisible(checked(details).visible);
            }),
            enable: enabler(true),
            disable: enabler(false),
            isEnabled: getter('enabled'),
            openPopup: apiAsync(( ) => {
                const win = recentBrowserWindow();
                if ( win !== null ) { this.trigger(win); }
            }),
            onClicked: this.onClicked,
        };
    }
};

/******************************************************************************/

// menus: items in the content area's context menu. As in Firefox, several
// top-level items go into a submenu named after the extension, and the
// click handler gets Firefox's OnClickData.

const ITEM_TYPES = new Set([ 'normal', 'checkbox', 'radio', 'separator' ]);
const ITEM_CONTEXTS = new Set([
    'all', 'audio', 'editable', 'frame', 'image', 'link', 'page', 'selection', 'video',
]);

const ContextMenus = class {
    constructor(ui) {
        this.ui = ui;
        this.extension = ui.extension;
        this.items = new Map();
        this.nextId = 1;
        this.onClicked = new EventManager('menus.onClicked');
        this.onShown = new EventManager('menus.onShown');
        this.onHidden = new EventManager('menus.onHidden');
        const manifest = this.extension.manifest;
        let icons = null;
        try {
            icons = iconSetOf(this.extension, manifest.icons, this.extension.getURL(''));
        } catch {
        }
        this.icons = icons;
    }

    /**************************************************************************/

    create(props) {
        if ( props === null || typeof props !== 'object' ) {
            throw new ExtensionError('Missing menu item properties');
        }
        const id = props.id !== undefined ? props.id : this.nextId++;
        if ( this.items.has(id) ) {
            throw new ExtensionError(`Menu item ID already exists: ${id}`);
        }
        const item = {
            id,
            parentId: undefined,
            type: 'normal',
            title: '',
            contexts: [ 'page' ],
            documentPatterns: null,
            targetPatterns: null,
            enabled: true,
            visible: true,
            checked: false,
        };
        this.apply(item, props);
        if ( item.type !== 'separator' && item.title === '' ) {
            throw new ExtensionError('A menu item needs a title');
        }
        this.items.set(id, item);
        return id;
    }

    apply(item, props) {
        if ( props.type !== undefined ) {
            if ( ITEM_TYPES.has(props.type) === false ) {
                throw new ExtensionError(`Invalid menu item type: ${props.type}`);
            }
            item.type = props.type;
        }
        if ( props.title !== undefined ) { item.title = String(props.title); }
        if ( props.contexts !== undefined ) {
            const contexts = [].concat(props.contexts);
            const unknown = contexts.find(c => ITEM_CONTEXTS.has(c) === false);
            if ( unknown !== undefined ) {
                throw new ExtensionError(`Unsupported menu context: ${unknown}`);
            }
            item.contexts = contexts;
        }
        if ( props.documentUrlPatterns !== undefined ) {
            item.documentPatterns = props.documentUrlPatterns === null
                ? null
                : new MatchPattern(props.documentUrlPatterns);
        }
        if ( props.targetUrlPatterns !== undefined ) {
            item.targetPatterns = props.targetUrlPatterns === null
                ? null
                : new MatchPattern(props.targetUrlPatterns);
        }
        for ( const flag of [ 'enabled', 'visible', 'checked' ] ) {
            if ( props[flag] !== undefined ) { item[flag] = props[flag] === true; }
        }
        if ( props.parentId !== undefined ) {
            if ( props.parentId !== null && this.items.has(props.parentId) === false ) {
                throw new ExtensionError(`No menu item with ID ${props.parentId}`);
            }
            for ( let id = props.parentId; id !== undefined && id !== null; id = this.items.get(id).parentId ) {
                if ( id === item.id ) {
                    throw new ExtensionError('A menu item cannot be its own ancestor');
                }
            }
            item.parentId = props.parentId === null ? undefined : props.parentId;
        }
    }

    update(id, props) {
        const item = this.items.get(id);
        if ( item === undefined ) {
            throw new ExtensionError(`No menu item with ID ${id}`);
        }
        if ( props !== null && typeof props === 'object' ) {
            this.apply(item, props);
        }
    }

    remove(id) {
        if ( this.items.has(id) === false ) {
            throw new ExtensionError(`No menu item with ID ${id}`);
        }
        this.items.delete(id);
        for ( const item of Array.from(this.items.values()) ) {
            if ( item.parentId === id && this.items.has(item.id) ) {
                this.remove(item.id);
            }
        }
    }

    removeAll() {
        this.items.clear();
    }

    /**************************************************************************/

    attachWindow(win) {
        const menu = win.document.getElementById('contentAreaContextMenu');
        if ( menu === null ) { return; }
        menu.addEventListener('popupshowing', this);
    }

    detachWindow(win) {
        const menu = win.document.getElementById('contentAreaContextMenu');
        if ( menu === null ) { return; }
        menu.removeEventListener('popupshowing', this);
        this.clear(menu);
    }

    // popupshowing, of the menu itself (not of a submenu).
    handleEvent(event) {
        const menu = event.currentTarget;
        if ( event.target === menu ) {
            this.onMenuShowing(menu);
        }
    }

    // The items are rebuilt each time: removing them when the menu hides
    // could come before the clicked item's command.
    clear(menu) {
        for ( const node of Array.from(menu.querySelectorAll(`[${MENU_MARK}]`)) ) {
            node.remove();
        }
    }

    onMenuShowing(menu) {
        this.clear(menu);
        const cm = menu.ownerGlobal.gContextMenu;
        if ( !cm || !cm.browser ) { return; }
        const data = this.contextDataOf(cm);
        const roots = this.shownChildren(undefined, data);
        if ( roots.length === 0 ) { return; }
        const doc = menu.ownerDocument;
        let top;
        if ( roots.length === 1 ) {
            top = this.buildNode(doc, roots[0], data);
        } else {
            top = doc.createElementNS(XUL_NS, 'menu');
            top.setAttribute('label', this.extension.localizedManifest().name);
            const popup = doc.createElementNS(XUL_NS, 'menupopup');
            for ( const item of roots ) {
                popup.appendChild(this.buildNode(doc, item, data));
            }
            top.appendChild(popup);
        }
        if ( this.icons !== null && top.localName !== 'menuseparator' ) {
            top.classList.add(top.localName === 'menu' ? 'menu-iconic' : 'menuitem-iconic');
            top.setAttribute('image', iconURLFor(this.icons, 16, menu.ownerGlobal));
        }
        const separator = doc.createElementNS(XUL_NS, 'menuseparator');
        const anchor = doc.getElementById('inspect-separator');
        for ( const node of [ separator, top ] ) {
            node.setAttribute(MENU_MARK, 'true');
            menu.insertBefore(node, anchor !== null && anchor.parentNode === menu ? anchor : null);
        }
    }

    shownChildren(parentId, data) {
        return Array.from(this.items.values()).filter(item =>
            item.parentId === parentId && this.matches(item, data)
        );
    }

    matches(item, data) {
        if ( item.visible === false ) { return false; }
        if ( item.contexts.some(c => data.contexts.has(c)) === false ) { return false; }
        if (
            item.documentPatterns !== null &&
            item.documentPatterns.matches(data.frameUrl || data.pageUrl) === false
        ) {
            return false;
        }
        if ( item.targetPatterns !== null ) {
            const targets = [ data.srcUrl, data.linkUrl ].filter(url => url !== undefined);
            if ( targets.some(url => item.targetPatterns.matches(url)) === false ) {
                return false;
            }
        }
        return true;
    }

    buildNode(doc, item, data) {
        if ( item.type === 'separator' ) {
            return doc.createElementNS(XUL_NS, 'menuseparator');
        }
        const children = this.shownChildren(item.id, data);
        let node;
        if ( children.length !== 0 ) {
            node = doc.createElementNS(XUL_NS, 'menu');
            const popup = doc.createElementNS(XUL_NS, 'menupopup');
            for ( const child of children ) {
                popup.appendChild(this.buildNode(doc, child, data));
            }
            node.appendChild(popup);
        } else {
            node = doc.createElementNS(XUL_NS, 'menuitem');
            if ( item.type === 'checkbox' || item.type === 'radio' ) {
                node.setAttribute('type', item.type);
                node.setAttribute('checked', String(item.checked));
            }
            node.addEventListener('command', event => {
                this.onItemCommand(item, data, event);
            });
        }
        const selection = data.selectionText || '';
        node.setAttribute('label', item.title.replace(/%s/g, selection));
        if ( item.enabled === false ) {
            node.setAttribute('disabled', 'true');
        }
        return node;
    }

    contextDataOf(cm) {
        const target = cm.target || null;
        const doc = target !== null ? target.ownerDocument : null;
        const win = doc !== null ? doc.defaultView : null;
        const contexts = new Set();
        if ( cm.inFrame ) { contexts.add('frame'); }
        if ( cm.isTextSelected ) { contexts.add('selection'); }
        if ( cm.onLink ) { contexts.add('link'); }
        if ( cm.onEditableArea || cm.onTextInput ) { contexts.add('editable'); }
        if ( cm.onImage ) { contexts.add('image'); }
        if ( cm.onVideo ) { contexts.add('video'); }
        if ( cm.onAudio ) { contexts.add('audio'); }
        if ( contexts.size === 0 ) { contexts.add('page'); }
        contexts.add('all');
        let mediaType;
        if ( cm.onImage ) {
            mediaType = 'image';
        } else if ( cm.onVideo ) {
            mediaType = 'video';
        } else if ( cm.onAudio ) {
            mediaType = 'audio';
        }
        let selectionText;
        if ( cm.isTextSelected && win !== null ) {
            selectionText = String(win.getSelection());
        }
        return {
            contexts,
            tab: this.ui.tracker.tabForBrowser(cm.browser),
            pageUrl: cm.browser.currentURI.spec,
            frameUrl: cm.inFrame && doc !== null ? doc.documentURI : undefined,
            frameId: win !== null && win.top !== win ? outerWindowIdOf(win) : 0,
            linkUrl: cm.onLink ? cm.linkURL : undefined,
            linkText: cm.onLink && typeof cm.linkTextStr === 'string' ? cm.linkTextStr : undefined,
            srcUrl: mediaType !== undefined ? cm.mediaURL : undefined,
            mediaType,
            selectionText,
            editable: Boolean(cm.onEditableArea || cm.onTextInput),
        };
    }

    onItemCommand(item, data, event) {
        const wasChecked = item.checked;
        if ( item.type === 'checkbox' ) {
            item.checked = !item.checked;
        } else if ( item.type === 'radio' ) {
            for ( const other of this.items.values() ) {
                if ( other.type === 'radio' && other.parentId === item.parentId ) {
                    other.checked = false;
                }
            }
            item.checked = true;
        }
        const info = {
            menuItemId: item.id,
            editable: data.editable,
            modifiers: [
                [ 'shiftKey', 'Shift' ],
                [ 'ctrlKey', 'Ctrl' ],
                [ 'altKey', 'Alt' ],
                [ 'metaKey', 'Command' ],
            ].filter(([ flag ]) => event[flag]).map(([ , name ]) => name),
            button: 0,
        };
        const optional = {
            parentMenuItemId: item.parentId,
            pageUrl: data.pageUrl,
            frameUrl: data.frameUrl,
            frameId: data.frameId,
            linkUrl: data.linkUrl,
            linkText: data.linkText,
            srcUrl: data.srcUrl,
            mediaType: data.mediaType,
            selectionText: data.selectionText,
        };
        for ( const [ key, value ] of Object.entries(optional) ) {
            if ( value !== undefined ) { info[key] = value; }
        }
        if ( item.type === 'checkbox' || item.type === 'radio' ) {
            info.checked = item.checked;
            info.wasChecked = wasChecked;
        }
        const tab = data.tab !== null ? this.ui.tracker.convertTab(data.tab) : undefined;
        this.onClicked.fire(info, tab);
    }

    namespace() {
        return {
            ACTION_MENU_TOP_LEVEL_LIMIT: 6,
            create: apiSync((context, props) => this.create(props)),
            update: apiAsync((context, id, props) => { this.update(id, props); }),
            remove: apiAsync((context, id) => { this.remove(id); }),
            removeAll: apiAsync(( ) => { this.removeAll(); }),
            refresh: apiAsync(( ) => {}),
            onClicked: this.onClicked,
            onShown: this.onShown,
            onHidden: this.onHidden,
        };
    }
};

/******************************************************************************/

// commands: the manifest's commands as XUL <key>s in every browser window.
// UXP has no UI for extension shortcuts: commands.update() sets them, and
// they persist in a pref (JSON, name -> shortcut; '' for none).

const MODIFIERS = {
    Alt: 'alt',
    Command: 'accel',
    Ctrl: 'accel',
    MacCtrl: 'control',
    Shift: 'shift',
};

// A shortcut ("Ctrl+Shift+U", "Alt+F7") as the attributes of a <key>, the
// way Firefox converts it; null if it is not a valid shortcut.
const keyAttributesOf = function(shortcut) {
    const parts = shortcut.split('+').map(s => s.trim());
    const key = parts.pop();
    const modifiers = parts.map(m => MODIFIERS[m]);
    if ( modifiers.includes(undefined) || new Set(modifiers).size !== modifiers.length ) {
        return null;
    }
    if ( /^[A-Z]$/.test(key) ) {
        return modifiers.length !== 0 ? { modifiers: modifiers.join(','), key } : null;
    }
    const keycode = /^[0-9]$/.test(key)
        ? `VK_${key}`
        : `VK${key.replace(/[A-Z]/g, '_$&').toUpperCase()}`;
    if ( typeof Ci.nsIDOMKeyEvent[`DOM_${keycode}`] !== 'number' ) { return null; }
    // Only function and media keys may go without a modifier.
    if ( modifiers.length === 0 && /^VK_(?:F\d+|MEDIA_\w+)$/.test(keycode) === false ) {
        return null;
    }
    return { modifiers: modifiers.join(','), keycode };
};

const Commands = class {
    constructor(ui) {
        this.ui = ui;
        this.declared = ui.extension.manifest.commands || {};
        this.onCommand = new EventManager('commands.onCommand');
        this.overrides = {};
        try {
            const stored = JSON.parse(Services.prefs.getCharPref(PREF_SHORTCUTS));
            if ( stored !== null && typeof stored === 'object' ) { this.overrides = stored; }
        } catch {
        }
    }

    suggestedShortcutOf(name) {
        const suggested = this.declared[name].suggested_key;
        if ( suggested === null || typeof suggested !== 'object' ) { return ''; }
        const os = { WINNT: 'windows', Darwin: 'mac', Linux: 'linux' }[Services.appinfo.OS];
        return suggested[os] || suggested.default || '';
    }

    shortcutOf(name) {
        return hasOwn(this.overrides, name) ? this.overrides[name] : this.suggestedShortcutOf(name);
    }

    getAll() {
        const { extension } = this.ui;
        return Object.keys(this.declared).map(name => ({
            name,
            description: extension.localizeString(this.declared[name].description || ''),
            shortcut: this.shortcutOf(name),
        }));
    }

    checkName(name) {
        if ( typeof name !== 'string' || hasOwn(this.declared, name) === false ) {
            throw new ExtensionError(`Unknown command: ${name}`);
        }
    }

    update(details) {
        if ( details === null || typeof details !== 'object' ) {
            throw new ExtensionError('Missing details');
        }
        this.checkName(details.name);
        if ( details.shortcut === undefined ) { return; }
        const shortcut = details.shortcut === null ? '' : String(details.shortcut);
        if ( shortcut !== '' && keyAttributesOf(shortcut) === null ) {
            throw new ExtensionError(`Invalid shortcut: ${shortcut}`);
        }
        this.overrides[details.name] = shortcut;
        this.save();
    }

    reset(name) {
        this.checkName(name);
        delete this.overrides[name];
        this.save();
    }

    save() {
        if ( Object.keys(this.overrides).length === 0 ) {
            Services.prefs.clearUserPref(PREF_SHORTCUTS);
        } else {
            Services.prefs.setCharPref(PREF_SHORTCUTS, JSON.stringify(this.overrides));
        }
        for ( const win of this.ui.tracker.windows ) {
            this.detachWindow(win);
            this.attachWindow(win);
        }
    }

    attachWindow(win) {
        const doc = win.document;
        const keyset = doc.createElementNS(XUL_NS, 'keyset');
        keyset.id = KEYSET_ID;
        for ( const name of Object.keys(this.declared) ) {
            const shortcut = this.shortcutOf(name);
            const attributes = shortcut !== '' ? keyAttributesOf(shortcut) : null;
            if ( attributes === null ) { continue; }
            const key = doc.createElementNS(XUL_NS, 'key');
            for ( const [ attribute, value ] of Object.entries(attributes) ) {
                if ( value !== '' ) { key.setAttribute(attribute, value); }
            }
            // A <key> without a command does not fire.
            key.setAttribute('oncommand', '//');
            key.addEventListener('command', ( ) => { this.onKey(win, name); });
            keyset.appendChild(key);
        }
        if ( keyset.firstChild === null ) { return; }
        doc.documentElement.appendChild(keyset);
    }

    detachWindow(win) {
        const keyset = win.document.getElementById(KEYSET_ID);
        if ( keyset !== null ) { keyset.remove(); }
    }

    onKey(win, name) {
        if ( name === '_execute_browser_action' ) {
            this.ui.action.trigger(win);
            return;
        }
        this.onCommand.fire(name, this.ui.tracker.convertTab(win.gBrowser.selectedTab));
    }

    namespace() {
        return {
            getAll: apiAsync(( ) => this.getAll()),
            update: apiAsync((context, details) => { this.update(details); }),
            reset: apiAsync((context, name) => { this.reset(name); }),
            onCommand: this.onCommand,
        };
    }
};

/******************************************************************************/

// options_ui: the add-on's options in the Add-ons Manager, also opened by
// runtime.openOptionsPage(). Firefox shows the page inside about:addons, or
// with open_in_tab in a tab; UXP's about:addons cannot host an extension
// page, so here it is always a tab. Both open it as Firefox does, through
// the browser's switchToTabHavingURI(): a tab showing that exact URL is
// selected, else a new one opens.
//
// The page's URL has the per-profile UUID, which install.rdf cannot know:
// it goes into the add-on database, where about:addons reads it, at every
// startup. That database is internal to the Add-ons Manager (no public API
// sets an add-on's options); if it ever goes, there is just no Options
// button.

const OptionsPage = class {
    constructor(extension) {
        this.extension = extension;
        const options = extension.manifest.options_ui;
        this.url = options instanceof Object && typeof options.page === 'string'
            ? extension.getURL(options.page)
            : '';
    }

    register() {
        if ( this.url === '' ) { return; }
        // From XPIProvider.jsm's global, another compartment: no instanceof.
        let database = null;
        try {
            database = Cu.import(XPI_PROVIDER_URL, {}).XPIDatabase;
        } catch {
        }
        if (
            database === null || typeof database !== 'object' ||
            typeof database.getVisibleAddonForID !== 'function' ||
            typeof database.setAddonProperties !== 'function'
        ) {
            logMessage('no Options button in the Add-ons Manager: its add-on database is not available');
            return;
        }
        const properties = {
            optionsType: AddonManager.OPTIONS_TYPE_TAB,
            optionsURL: this.url,
        };
        database.getVisibleAddonForID(this.extension.id, addon => {
            if ( addon === null || this.extension.shutdownStarted ) { return; }
            const current = Object.keys(properties).every(key => addon[key] === properties[key]);
            if ( current ) { return; }
            database.setAddonProperties(addon, properties);
        });
    }

    open() {
        if ( this.url === '' ) {
            throw new ExtensionError('No `options_ui` declared');
        }
        const win = recentBrowserWindow();
        if ( win === null ) {
            throw new ExtensionError('No browser window available');
        }
        win.switchToTabHavingURI(this.url, true);
    }
};

/******************************************************************************/

// Follows the browser windows through the tab tracker (api-tabs.js).

const BrowserUI = class {
    constructor(extension) {
        this.extension = extension;
        this.tracker = extension.tabTracker;
        this.action = new BrowserAction(this);
        this.menus = new ContextMenus(this);
        this.commands = new Commands(this);
        this.parts = [ this.action, this.menus, this.commands ];
    }

    start() {
        this.action.start();
        this.tracker.addChromeObserver(this);
    }

    stop() {
        this.tracker.removeChromeObserver(this);
        for ( const win of this.tracker.windows ) {
            this.onWindowDetached(win);
        }
        this.action.stop();
    }

    onWindowAttached(win) {
        for ( const part of this.parts ) {
            try {
                part.attachWindow(win);
            } catch (ex) {
                Cu.reportError(ex);
            }
        }
    }

    onWindowDetached(win) {
        for ( const part of this.parts ) {
            try {
                part.detachWindow(win);
            } catch (ex) {
                Cu.reportError(ex);
            }
        }
    }

    onTabSelected(tab) {
        this.action.renderWindow(tab.ownerGlobal);
    }

    onTabNavigated(tab) {
        this.action.onTabNavigated(this.tracker.getId(tab.linkedBrowser));
    }

    onTabRemoved(tabId) {
        this.action.onTabRemoved(tabId);
    }
};

const createUIAPIs = function(extension) {
    const ui = new BrowserUI(extension);
    ui.start();
    extension.onShutdown(( ) => { ui.stop(); });
    const options = new OptionsPage(extension);
    options.register();

    const menus = ui.menus.namespace();
    const tree = {
        browserAction: ui.action.namespace(),
        menus,
        contextMenus: menus,
        commands: ui.commands.namespace(),
        runtime: {
            openOptionsPage: apiAsync(( ) => { options.open(); }),
        },
    };

    return {
        build: ( ) => tree,
    };
};

/******************************************************************************/

// The add-on removed: its button's place goes too, as when Firefox removes
// a WebExtension's browserAction. (PREF_BUTTON_PLACED and PREF_SHORTCUTS go
// with the runtime's other prefs: see Extension.uninstall().)
const forgetBrowserUI = function() {
    if ( CustomizableUI !== null ) {
        CustomizableUI.removeWidgetFromArea(BUTTON_ID);
        return;
    }
    // Pale Moon: the button's ID out of the toolbars' items, as persisted
    // for the windows to come and in the open ones; those of custom toolbars
    // are on the <toolbarset>. The attribute's new value, or undefined if it
    // does not name the button.
    const without = (attribute, value) => {
        const saved = SAVED_TOOLBAR.test(attribute) ? savedToolbarOf(value) : null;
        if ( saved === null && attribute !== 'currentset' ) { return; }
        const items = (saved !== null ? saved.items : value).split(/\s*,\s*/);
        if ( items.includes(BUTTON_ID) === false ) { return; }
        // Without a value, a toolbar would get its default items.
        const kept = items.filter(id => id !== BUTTON_ID).join() || '__empty';
        return saved !== null ? saved.withItems(kept) : kept;
    };
    const store = Cc['@mozilla.org/xul/xulstore;1'].getService(Ci.nsIXULStore);
    const ids = store.getIDsEnumerator(BROWSER_URL);
    while ( ids.hasMore() ) {
        const id = ids.getNext();
        const attributes = store.getAttributeEnumerator(BROWSER_URL, id);
        while ( attributes.hasMore() ) {
            const attribute = attributes.getNext();
            const value = without(attribute, store.getValue(BROWSER_URL, id, attribute));
            if ( value === undefined ) { continue; }
            store.setValue(BROWSER_URL, id, attribute, value);
        }
    }
    const windows = Services.wm.getEnumerator('navigator:browser');
    while ( windows.hasMoreElements() ) {
        for ( const node of windows.getNext().document.querySelectorAll('toolbar, toolbarset') ) {
            for ( const { name, value } of Array.from(node.attributes) ) {
                const kept = without(name, value);
                if ( kept !== undefined ) { node.setAttribute(name, kept); }
            }
        }
    }
};

/******************************************************************************/

return { createUIAPIs, forgetBrowserUI };

})();
