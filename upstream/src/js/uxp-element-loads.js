/*******************************************************************************

    uBlock Origin for UXP - blocked loads judged before their request exists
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

// [uBlock-UXP] UXP tells when a page's element (img, iframe, object, embed,
// video, audio) starts loading what it shows, before the request exists
// (browser.uxp.onElementLoad, our layer's): answering that the request will
// be blocked hides the element there and then, before it is painted. The
// collapser (domCollapser in contentscript.js) only learns of a blocked
// element from its error event, then asks; the empty box shows meanwhile.
// It still runs, for what is only blocked later (CNAME uncloaking,
// redirects). Each listener has a filtering context of its own: it may run
// while a page's script runs, whatever uBO was doing with the shared one. A
// frame's own frameId isn't known yet (-1): filterRequest() needs it for
// click-to-load only, whose frames are redirected on their first load,
// never hidden.
//
// Scripts and style sheets (browser.uxp.onBeforeLoad): one which uBO blocks
// outright is refused before its request exists, and the HTML parser goes
// on at once, instead of waiting for the request to be made, blocked and
// its end reported back. Counted and logged here, as onBeforeRequest()
// (traffic.js) does, since no request follows. What is redirected or only
// blocked once its name is uncloaked (CNAME) goes on to be a request.
// Off unless the advanced setting uxpRefuseBlockedLoads is turned on: each
// allowed script and style sheet is then filtered twice, here and as a
// request (30-50 ms of the page's thread on a script-heavy page), and a
// refused load isn't quite a blocked request: its error event comes a task
// later (see refuses() in api-content.js), and it counts once per document
// and URL.
//
// The listeners are made by traffic.js, with uBO's network listeners, which
// gives them µb and the logger. This module doesn't import background.js:
// that kept uBO's background page from starting, with no error shown, on
// both browsers, wherever traffic.js imported this (the cause, in how UXP
// loads the modules, wasn't pinned down). broadcast.js, which imports none
// of uBO's own state, is fine.

import { onBroadcast } from './broadcast.js';

// The layer keeps a document's answers, by URL, and asks once per load (see
// ElementLoads in api-content.js). When filtering changes (the site trusted,
// a rule or a list changed), they are dropped: what the page loads next is
// asked about again, as each request is on Firefox. Kept, a script refused
// or an image hidden before the site was trusted would stay so until the
// page is reloaded.
let filteringChanges = null;    // the BroadcastChannel, kept referenced

const forgetOnFilteringChange = ( ) => {
    if ( filteringChanges !== null ) { return; }
    filteringChanges = onBroadcast(msg => {
        if ( msg.what !== 'filteringBehaviorChanged' ) { return; }
        self.browser.uxp.forgetLoadAnswers?.();
    });
};

// As in onBeforeRequest() (traffic.js): a page's first loads may come before
// uBO knows of its navigation.
const pageStoreOf = (µb, tabId) => {
    const pageStore = µb.pageStoreFromTabId(tabId);
    if ( pageStore !== null ) { return pageStore; }
    const tabContext = µb.tabContextManager.mustLookup(tabId);
    if ( tabContext.tabId < 0 ) { return null; }
    vAPI.tabs.onNavigation({ tabId, frameId: 0, url: tabContext.rawURL });
    return µb.pageStoreFromTabId(tabId);
};

export const elementLoadListener = µb => {
    forgetOnFilteringChange();
    const context = new µb.FilteringContext();
    return details => {
        if ( µb.userSettings.collapseBlocked !== true ) { return; }
        const pageStore = pageStoreOf(µb, details.tabId);
        if ( pageStore === null ) { return; }
        const fctxt = context.fromWebrequestDetails(details);
        if ( pageStore.collapsibleResources.has(fctxt.itype) === false ) { return; }
        if ( pageStore.filterRequest(fctxt) !== 1 ) { return; }
        if ( fctxt.redirectURL !== undefined ) { return; }
        return { collapse: true };
    };
};

export const loadRefusalListener = (µb, logger) => {
    forgetOnFilteringChange();
    const context = new µb.FilteringContext();
    return details => {
        const pageStore = pageStoreOf(µb, details.tabId);
        if ( pageStore === null ) { return; }
        const fctxt = context.fromWebrequestDetails(details);
        if ( pageStore.filterRequest(fctxt) !== 1 ) { return; }
        if ( fctxt.redirectURL !== undefined ) { return; }
        pageStore.journalAddRequest(fctxt, 1);
        if ( logger.enabled ) {
            fctxt.setRealm('network').toLogger();
        }
        return { cancel: true };
    };
};
