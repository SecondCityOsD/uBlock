/*******************************************************************************

    uBlock Origin for UXP - HTML filters which only stop inline scripts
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

import logger from './logger.js';

// [uBlock-UXP] HTML filtering holds a page back until all of it has come,
// to take elements out of it before the browser has any. Most HTML filters
// only take out an inline script by its text (##^script:has-text(...)): on
// UXP, the page itself can stop it, just before it would run
// (browser.uxp.stopScripts(), our layer's). So when all of a page's HTML
// filters are of that kind, the page isn't held back: stop() is true then.
// Not while the logger is open: it lists what HTML filters take out.
//
// The kind: `script`, with attributes, an id or classes, and has-text tasks,
// whose regexes are as PSelectorHasTextTask makes them. Others, as a script
// with a src (`script[src*="ads."]`), which HTML filtering keeps from being
// fetched, stay with it.
//
// The HTML filtering engine (html-filtering.js) keeps one of these, which
// traffic.js asks for each page it would hold back.

/******************************************************************************/

const reScriptOnly = /^script(?:\[[^\]]+\]|[#.][\w-]+)*$/;

export class ScriptStops {
    // `regexFromString`: the engine's, as PSelectorHasTextTask uses it.
    constructor(regexFromString) {
        this.regexFromString = regexFromString;
        // selector -> what browser.uxp.stopScripts() takes, or null
        this.known = new Map();
    }

    clear() {
        this.known.clear();
    }

    stopOf(selector) {
        let stop = this.known.get(selector);
        if ( stop !== undefined ) { return stop; }
        stop = null;
        const o = JSON.parse(selector);
        if (
            typeof o.selector === 'string' && reScriptOnly.test(o.selector) &&
            Array.isArray(o.tasks) && o.tasks.length !== 0 &&
            o.tasks.every(task => task[0] === 'has-text')
        ) {
            stop = {
                selector: o.selector,
                needles: o.tasks.map(task => {
                    const { source, flags } = this.regexFromString(task[1]);
                    return { source, flags };
                }),
            };
        }
        this.known.set(selector, stop);
        return stop;
    }

    // `selectors`: what the engine's retrieve() gave for the page.
    stop(requestId, selectors) {
        const uxp = self.browser?.uxp;
        if ( typeof uxp?.stopScripts !== 'function' ) { return false; }
        if ( selectors.plains.size !== 0 || logger.enabled ) { return false; }
        const filters = [];
        for ( const selector of selectors.procedurals ) {
            const stop = this.stopOf(selector);
            if ( stop === null ) { return false; }
            filters.push(stop);
        }
        return uxp.stopScripts(requestId, filters) === true;
    }
}
