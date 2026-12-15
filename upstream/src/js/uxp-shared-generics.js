/*******************************************************************************

    uBlock Origin for UXP - the generic cosmetic filters which pages share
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

/* global browser */

// [uBlock-UXP] uBO looks at the classes and ids of each page, and injects the
// generic filters which have them. On UXP, that shows ads until the filters
// arrive (a page not painted yet gets one animation frame a second, and each
// message may wait for the HTML parser), and each sheet injected makes the
// engine restyle the whole page. But UXP's pages can share a sheet, at next to
// no cost per page (browser.uxp.registerSheet()), and one with all of the
// generic filters costs a page nothing to speak of: UXP files selectors by
// the id, class or tag of their last part, and only looks at those an element
// has. So all pages get all of them, before anything of theirs shows, and
// nothing looks at the pages. Apart:
// - excepted: those which a filter list excepts on some sites, or which a
//   :style() filter may show on some sites, and the highly generic ones
//   (`[id^="div-gpt-ad"]`, which uBO gives each page with its specific
//   filters: 500 selectors, ~0.2 MB a page, sheet and rules). A sheet of
//   their own, shared by all pages but those of these sites, which get
//   theirs with their specific filters, as before.
// - searching: those whose last part UXP can't file: it would test them
//   against every element (`#cmdTextDisplay ~ *`: against every sibling of
//   every element). Looked up once a page has the key they need.
// The agent level is the one with which UXP shares sheets (see SharedSheets in
// api-content.js).
//
// The cosmetic filtering engine (cosmetic-filtering.js) keeps one of these,
// as `shared`; its retrieveSpecificSelectors() gives pages the sheets, and
// the content script (contentscript.js) watches for the searching ones.

import µb from './background.js';

/******************************************************************************/

// The last compound of a selector: the part its element has to match, by
// which UXP files it (id, class, tag, else tested against every element).
// What is between brackets and parentheses is left out.
const reEscape = /^\\(?:[0-9a-f]{1,6}\s?|[^]|$)/i;

const subjectOf = selector => {
    let out = '';
    let depth = 0;
    let quote = '';
    for ( let i = 0; i < selector.length; i++ ) {
        const c = selector.charAt(i);
        if ( c === '\\' ) {
            // `\5f `: a code point, whose space isn't a combinator
            i += reEscape.exec(selector.slice(i))[0].length - 1;
            continue;
        }
        if ( quote !== '' ) {
            if ( c === quote ) { quote = ''; }
            continue;
        }
        if ( c === '"' || c === "'" ) { quote = c; continue; }
        if ( c === '[' || c === '(' ) { depth += 1; continue; }
        if ( c === ']' || c === ')' ) { depth -= 1; continue; }
        if ( depth !== 0 ) { continue; }
        if ( /[\s>+~]/.test(c) ) { out = ''; continue; }
        out += c;
    }
    return out;
};

const reFiled = /^[a-z]|[.#]/i;
// A class or an id which can't be one for UXP (`#-`) would void the rule it
// shares with others.
const reNamed = /^[.#](?:--|-?(?:[a-z_\\]|[^\x00-\x7f]))/i;
const reShowingStyle = /\bdisplay\s*:\s*(?!none\b)/;
const reSelectorTokens = /[.#][\w-]+/g;

// A :style() filter which may show what a generic filter hides.
export const isShowingProcedural = pfilter =>
    Array.isArray(pfilter.action) &&
    pfilter.action[0] === 'style' &&
    reShowingStyle.test(pfilter.action[1]);

const ruleFrom = selectors =>
    `${selectors.join(',\n')}\n{display:none!important;}`;

const cssFrom = (simple, others) => {
    const out = [];
    // https://github.com/uBlockOrigin/uBlock-issues/issues/1692
    //   A filter which is but a class or an id is not for html/body.
    for ( let i = 0; i < simple.length; i += 256 ) {
        out.push(ruleFrom(
            simple.slice(i, i + 256).map(s => s + ':not(html):not(body)')
        ));
    }
    // UXP may not know a selector: a rule of its own.
    for ( const selector of others ) {
        out.push(ruleFrom([ selector ]));
    }
    return out.join('\n');
};

/******************************************************************************/

export class SharedGenerics {
    // `keyFromSelector`: the engine's, the key (id, class) by which uBO
    // files a generic filter, which a page must have for it to apply.
    constructor(engine, keyFromSelector) {
        this.engine = engine;
        this.keyFromSelector = keyFromSelector;
        // Made when a page first needs them, or before that once uBO is
        // idle (soon()).
        this.sheets = undefined;
        // Undefined until then, false if the browser doesn't share them.
        this.sharing = undefined;
        this.timer = vAPI.defer.create(( ) => { this.get(); });
    }

    // The engine is frozen: the sheets are made once uBO is idle.
    soon() {
        this.timer.onidle(1000, { timeout: 5000 });
    }

    // The engine's filters change: pages keep the sheets they have.
    drop() {
        const { sheets } = this;
        if ( sheets === undefined ) { return; }
        this.sheets = undefined;
        for ( const name of [ ...sheets.names, sheets.exceptedName ] ) {
            if ( name === '' ) { continue; }
            browser.uxp.unregisterSheet(name);
        }
    }

    // One which a page gets once it has the key it needs.
    isSearching(selector) {
        return this.sheets !== undefined && this.sheets.searching.has(selector);
    }

    // Undefined without them: not frozen yet, no generic filters, not UXP,
    // or the browser doesn't share them.
    get() {
        // Turned off: uBO's own way, from the next page on.
        if ( µb.hiddenSettings.uxpSharedGenericFilters === false ) {
            this.drop();
            return;
        }
        if ( this.sheets !== undefined ) { return this.sheets; }
        const { engine } = this;
        if ( engine.frozen !== true || engine.lowlyGeneric.size === 0 ) { return; }
        const { uxp } = browser;
        if ( uxp === undefined || this.sharing === false ) { return; }
        // Should the browser not share their rules between pages, as it
        // does (see SharedSheets in api-content.js): uBO's own way, from
        // then on.
        if ( this.sharing === undefined ) {
            this.sharing = true;
            uxp.onSheetsNotShared?.addListener(( ) => {
                this.sharing = false;
                this.drop();
            });
        }

        // The exceptions of all sites, and those for some sites only
        const exceptedEverywhere = new Set();
        const everywhere = new Set();
        engine.specificFilters.retrieveGenerics(everywhere);
        for ( const s of everywhere ) {
            if ( s.charCodeAt(0) !== 0x2D /* - */ ) { continue; }
            exceptedEverywhere.add(s.slice(1));
        }
        const exceptedSomewhere = new Set();
        const shown = new Set();
        for ( const s of engine.specificFilters.strings() ) {
            if ( s.charCodeAt(0) === 0x2D /* - */ ) {
                exceptedSomewhere.add(s.slice(1));
                continue;
            }
            if ( s.charCodeAt(1) !== 0x7B /* { */ ) { continue; }
            if ( s.includes('"style"') === false ) { continue; }
            if ( s.includes('display') === false ) { continue; }
            const pfilter = JSON.parse(s.slice(1));
            if ( isShowingProcedural(pfilter) === false ) { continue; }
            for ( const token of pfilter.raw.match(reSelectorTokens) || [] ) {
                shown.add(token);
            }
        }

        const simple = [], others = [];
        const simpleExcepted = [], othersExcepted = [];
        const searching = new Map();
        for ( const [ hash, selectors ] of engine.lowlyGeneric ) {
            for ( const selector of selectors.split(',\n') ) {
                if ( exceptedEverywhere.has(selector) ) { continue; }
                const key = this.keyFromSelector(selector);
                const isSimple = selector === key && reNamed.test(selector);
                if ( isSimple === false && reFiled.test(subjectOf(selector)) === false ) {
                    searching.set(selector, {
                        key: key.charAt(0) + self.CSS.escape(key.slice(1)),
                        hash,
                    });
                    continue;
                }
                if ( exceptedSomewhere.has(selector) || shown.has(key) ) {
                    (isSimple ? simpleExcepted : othersExcepted).push(selector);
                } else {
                    (isSimple ? simple : others).push(selector);
                }
            }
        }
        const highly = [];
        for ( const entry of Object.values(engine.highlyGeneric) ) {
            for ( const selector of entry.dict ) {
                if ( exceptedEverywhere.has(selector) ) { continue; }
                highly.push(selector);
            }
        }

        const names = [];
        if ( simple.length !== 0 || others.length !== 0 ) {
            names.push(uxp.registerSheet(cssFrom(simple, others)));
        }
        const excepted = new Set([ ...simpleExcepted, ...othersExcepted, ...highly ]);
        const exceptedName = excepted.size !== 0
            ? uxp.registerSheet(cssFrom(simpleExcepted, [ ...othersExcepted, ...highly ]))
            : '';
        this.sheets = {
            names,
            exceptedName,
            searching,
            // What to insert in a page: names of shared sheets and, on a
            // site which has filters about some of the excepted ones, a
            // sheet of its own -- at the user level, as its other filters
            // are, the highly generic ones as uBO writes them. The comment
            // it ends with keeps it out of what DOMFilterer.explodeCSS()
            // reports, as the names are (see resolve() in contentscript.js).
            sheetsFor: (exceptions, hasShowing) => {
                if ( exceptedName === '' ) { return names; }
                const own = hasShowing || exceptions.some(s => excepted.has(s));
                if ( own === false ) { return [ ...names, exceptedName ]; }
                const set = new Set(exceptions);
                const isKept = s => set.has(s) === false;
                const css = [
                    cssFrom(simpleExcepted.filter(isKept), othersExcepted.filter(isKept)),
                    ...engine.highlyGenericOf(exceptions).css,
                ].filter(s => s !== '').join('\n');
                if ( css === '' ) { return names; }
                return [ ...names, css + '\n/* excepted */' ];
            },
        };
        return this.sheets;
    }
}
