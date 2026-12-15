/*******************************************************************************

    uBlock Origin for UXP - the scriptlets of each document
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

// [uBlock-UXP] How scriptlets reach pages on UXP: the `scripting` which
// scriptlet-filtering.js uses, in place of vapi-scripting.js's.
//
// On Firefox, uBO registers a content script per site (vapi-scripting.js)
// before it knows which document it will land in: every scriptlet which
// may apply to some document of the site, those of filters for any site
// by a regex or a path, and those of filters for frames in some other
// site's pages (`example.com>>##+js(...)`). The code then works out in the
// page which of them apply (scriptlet.template.js). On Wikipedia, that is
// 109 KB of code in the page and 30 KB in the content script's sandbox,
// for each document, where one scriptlet runs.
//
// On UXP, the add-on's layer asks uBO as each document of a tab starts
// (browser.uxp.onDocumentStart, api-content.js), knowing its address and
// its top page's, in the same process: uBO answers with the scriptlets
// which apply there, as the page would have chosen them, and only those.
// A choice gets a key, by its scriptlets, not by site; the layer keeps the
// code of the keys it has seen, so documents of other sites with the same
// scriptlets reuse it, and asks for the code only of a key it hasn't got.
// uBO keeps none: the code of a choice is some 40-70 KB, and the layer
// would hold a copy of each in its own memory anyway.
//
// The page's choice needs the top page's address of a frame, which it reads
// from location.ancestorOrigins: UXP has none (Location.webidl), so there
// frames never got the scriptlets of `>>` filters, and the trusted-site
// check before the scriptlets looked at the frame's own address instead of
// its page's. Here the layer gives the top page's.

import * as vapiScripting from './vapi-scripting.js';
import { domainFromHostname, hostnameFromURI } from './uri-utils.js';
import { compileRegexOrPathTarget } from './make-scriptlets.js';
import { sessionFirewall } from './filtering-engines.js';
import µb from './background.js';

/******************************************************************************/

// Choices whose key is kept, at most: twice as many as the layer keeps the
// code of (api-content.js, DOCUMENT_SCRIPTS_MAX), so a choice keeps its key
// as long as the layer may hold its code.
const KEYS_MAX = 64;

const reIsHTTP = /^https?:\/\//;

// The names a document's origin answers to, as scriptlet-begin.template.js
// lists them: its hostname, the hostname's parents and `*` (`hns`), and the
// entity form of each (`example.*`).
const namesOf = function(hostname) {
    const hns = [ hostname ];
    for ( let pos = 0; ; ) {
        pos = hostname.indexOf('.', pos) + 1;
        if ( pos === 0 ) { break; }
        hns.push(hostname.slice(pos));
    }
    hns.push('*');
    const names = new Set(hns);
    for ( let hn of hns ) {
        for (;;) {
            const pos = hn.lastIndexOf('.');
            if ( pos === -1 ) { break; }
            hn = hn.slice(0, pos);
            names.add(`${hn}.*`);
        }
    }
    return { hns, names };
};

// What the page would read from location: its origin's hostname, or ''.
const originOf = function(href) {
    try {
        const url = new URL(href);
        if ( url.origin === 'null' ) { return null; }
        return url;
    } catch {
    }
    return null;
};

/******************************************************************************/

const DocumentScriptlets = class {
    constructor() {
        this.engine = null;
        this.getContentScripts = null;
        // Bumped whenever uBO resets its scripting: new filters, settings,
        // the logger opened or closed.
        this.generation = 0;
        this.count = 0;
        // Choice ("selector\nselector...") -> key, the most recently used
        // last.
        this.keys = new Map();
        // Regex and path targets -> { needle, hn: RegExp, pn: RegExp }
        this.matchers = new Map();
        this.firstPartyRules = null;
    }

    // Whether the layer asks: on UXP, from browser.uxp.
    start(engine, getContentScripts) {
        const api = self.browser?.uxp?.onDocumentStart;
        if ( typeof api?.addListener !== 'function' ) { return false; }
        this.engine = engine;
        this.getContentScripts = getContentScripts;
        api.addListener(details => this.scriptsFor(details));
        return true;
    }

    reset() {
        this.generation += 1;
        this.count = 0;
        this.keys.clear();
        this.matchers.clear();
        this.firstPartyRules = null;
    }

    // details: { url, topURL }; the top page's address only for a frame.
    scriptsFor(details) {
        if ( this.engine === null || this.engine.scriptletDB.size === 0 ) { return; }
        const { url } = details;
        if ( reIsHTTP.test(url) === false ) { return; }
        const hostname = hostnameFromURI(url);
        if ( hostname === '' ) { return; }
        // The page reads its top page's origin, not its address.
        const top = typeof details.topURL === 'string' ? originOf(details.topURL) : null;
        if ( this.bailsOut(top !== null ? `${top.origin}/` : url) ) { return; }
        const own = namesOf(hostname);
        own.path = new URL(url).pathname;
        const topNames = top !== null ? namesOf(hostnameFromURI(top.href)) : null;
        const doc = { own, top: topNames };
        const chosen = this.choose(hostname, doc);
        if ( chosen.length === 0 ) { return; }
        const choice = chosen.join('\n');
        let key = this.keys.get(choice);
        if ( key !== undefined ) {
            this.keys.delete(choice);
        } else {
            this.count += 1;
            key = `${this.generation}.${this.count}`;
            if ( this.keys.size >= KEYS_MAX ) {
                this.keys.delete(this.keys.keys().next().value);
            }
        }
        this.keys.set(choice, key);
        // The layer asks at once, if at all; after a reset, a key's code
        // may not be what it was.
        const { generation } = this;
        return {
            key,
            code: ( ) => generation === this.generation
                ? this.codeOf(url, chosen)
                : null,
        };
    }

    // As isTrustedContext() and topFrameRulesMatcher() in the code uBO puts
    // before its scriptlets (scriptlet-filtering.js): none in documents of a
    // trusted site's page, nor of a page whose site has a first-party allow
    // rule.
    bailsOut(href) {
        const hostname = hostnameFromURI(href);
        const trusted = µb.trustedSites.getMatcher();
        if ( trusted.match(trusted.data, href, hostname) ) { return true; }
        if ( this.firstPartyRules === null ) {
            this.firstPartyRules = new Map(sessionFirewall.export1stPartyRules());
        }
        const rules = this.firstPartyRules;
        if ( rules.size === 0 ) { return false; }
        let pos = 0;
        do {
            const value = rules.get(hostname.slice(pos));
            if ( typeof value === 'boolean' ) { return value; }
            pos = hostname.indexOf('.', pos) + 1;
        } while ( pos !== 0 );
        return rules.get('*') === true;
    }

    // The scriptlets the page would run, as scriptlet.template.js picks them
    // among those uBO would give its site: a filter for one of its names, or
    // for its top page's (`>>`), or whose regex or path matches; none
    // excepted; nothing at all where all are (`#@#+js()`).
    choose(hostname, doc) {
        const candidates = this.engine.scriptletDB.retrieveOne(hostname, domainFromHostname(hostname));
        const chosen = [];
        for ( const [ selector, details ] of candidates ) {
            const excluded = details.excludeMatches !== undefined &&
                details.excludeMatches.some(target => this.targets(target, doc));
            if ( selector === '[]' ) {
                if ( excluded ) { return []; }
                continue;
            }
            if ( excluded || details.matches === undefined ) { continue; }
            if ( details.matches.some(target => this.targets(target, doc)) ) {
                chosen.push(selector);
            }
        }
        return chosen;
    }

    targets(target, doc) {
        if ( target.includes('/') ) {
            const { own } = doc;
            const matcher = this.matcherOf(target);
            for ( const hn of own.hns ) {
                if ( hn.includes(matcher.needle) === false ) { continue; }
                if ( matcher.hn.test(hn) === false ) { continue; }
                if ( matcher.pn !== null && matcher.pn.test(own.path) === false ) { continue; }
                return true;
            }
            return false;
        }
        if ( target.endsWith('>>') ) {
            return doc.top !== null && doc.top.names.has(target.slice(0, -2));
        }
        return doc.own.names.has(target);
    }

    matcherOf(target) {
        let matcher = this.matchers.get(target);
        if ( matcher === undefined ) {
            const { needle, hn, pn } = compileRegexOrPathTarget(target);
            try {
                matcher = {
                    needle,
                    hn: new RegExp(hn),
                    pn: pn !== undefined ? new RegExp(pn) : null,
                };
            } catch {
                // Cut in two at the first `\/`, a regex may not be one
                // anymore: no document is its target.
                matcher = { needle, hn: /(?!)/, pn: null };
            }
            this.matchers.set(target, matcher);
        }
        return matcher;
    }

    // uBO's own code for the scriptlets, each for any site: the page has
    // nothing left to choose.
    codeOf(url, chosen) {
        const scriptlets = new Map(chosen.map(selector => [ selector, { matches: [ '*' ] } ]));
        const result = this.getContentScripts(url, { scriptlets });
        return {
            isolated: result.isolatedCode,
            main: result.mainCode,
        };
    }
};

const documentScriptlets = new DocumentScriptlets();

/******************************************************************************/

export const scripting = {
    async start(getContentScripts, engine) {
        if (
            µb.hiddenSettings.uxpScriptletsPerPage &&
            documentScriptlets.start(engine, getContentScripts)
        ) {
            return;
        }
        return vapiScripting.start(getContentScripts);
    },
    reset() {
        documentScriptlets.reset();
        vapiScripting.reset();
    },
};

/******************************************************************************/
