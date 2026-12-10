/*******************************************************************************

    uBlock Origin for UXP - blocked elements hidden before they are painted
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
// redirects). A filtering context of its own: this may run while a page's
// script runs, whatever uBO was doing with the shared one. A frame's own
// frameId isn't known yet (-1): filterRequest() needs it for click-to-load
// only, whose frames are redirected on their first load, never hidden.
//
// The listener is made by traffic.js, with uBO's network listeners, which
// gives it µb. This module doesn't import background.js: that kept uBO's
// background page from starting, with no error shown, on both browsers,
// wherever traffic.js imported this (the cause, in how UXP loads the
// modules, wasn't pinned down).

export const elementLoadListener = µb => {
    const context = new µb.FilteringContext();
    return details => {
        if ( µb.userSettings.collapseBlocked !== true ) { return; }
        const { tabId } = details;
        let pageStore = µb.pageStoreFromTabId(tabId);
        // As in onBeforeRequest() (traffic.js): a page's first elements may
        // come before uBO knows of its navigation.
        if ( pageStore === null ) {
            const tabContext = µb.tabContextManager.mustLookup(tabId);
            if ( tabContext.tabId < 0 ) { return; }
            vAPI.tabs.onNavigation({ tabId, frameId: 0, url: tabContext.rawURL });
            pageStore = µb.pageStoreFromTabId(tabId);
            if ( pageStore === null ) { return; }
        }
        const fctxt = context.fromWebrequestDetails(details);
        if ( pageStore.collapsibleResources.has(fctxt.itype) === false ) { return; }
        if ( pageStore.filterRequest(fctxt) !== 1 ) { return; }
        if ( fctxt.redirectURL !== undefined ) { return; }
        return { collapse: true };
    };
};
