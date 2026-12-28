<p align="center">
<a href="https://github.com/SecondCityOsD/uBlock/releases/latest"><img src="https://img.shields.io/github/v/release/SecondCityOsD/uBlock?label=Release" alt="Latest release"></a>
<a href="https://github.com/SecondCityOsD/uBlock/releases"><img src="https://img.shields.io/github/downloads/SecondCityOsD/uBlock/total?label=Downloads" alt="Downloads"></a>
<a href="https://github.com/SecondCityOsD/uBlock/issues"><img src="https://img.shields.io/github/issues/SecondCityOsD/uBlock?label=Issues" alt="Open issues"></a>
<a href="LICENSE.txt"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPLv3"></a>
</p>

***

<h1 align="center">
<sub>
<img src="upstream/src/img/ublock.svg" height="38" width="38" alt="">
</sub>
uBlock Origin for Pale Moon and Basilisk
</h1>

[uBlock Origin][uBO] (uBO) is an efficient content blocker: it blocks ads, trackers, popups, malware sites and more, with the filter lists you choose. This port brings today's uBO to [Pale Moon][Pale Moon] and [Basilisk][Basilisk], the browsers built on the [Unified XUL Platform][UXP] (UXP), where only the legacy 1.16 versions could run.

It is uBO's own code, with the same filtering engine, filter lists, popup, dashboard, element picker and logger, and it follows uBO's stable releases.

| Browser | Supported versions | Install from |
| ------- | ------------------ | ------------ |
| Pale Moon | 35.x | [GitHub - Releases][Latest] |
| Basilisk | 2026 or later | [GitHub - Releases][Latest] |

***

* [Installation](#installation)
* [Documentation](#documentation)
* [What is different on UXP](#what-is-different-on-uxp)
* [Support](#support)
* [Building](#building)
* [About](#about)

## Installation

1. Disable or remove any other content blocker, the legacy uBlock Origin 1.16 included. To keep its settings, first save them with *Back up to file* on the Settings pane of its dashboard, and load that file with *Restore from file* on the same pane of the new one.
2. Download the `.xpi` file of the [latest release][Latest].
3. Open the file in Pale Moon or Basilisk, or drag it onto the browser's window.

The browser then offers new versions as it does for any other add-on.

eMatrix can stay: the two work side by side.

## Documentation

<table>
    <thead>
        <tr>
            <th>Basic Mode</th>
            <th>Advanced Mode</th>
        </tr>
    </thead>
    <tbody>
        <tr>
            <td>The <a href="https://github.com/gorhill/uBlock/wiki/Quick-guide:-popup-user-interface">simple popup</a>, ready to use once installed.</td>
            <td>The <a href="https://github.com/gorhill/uBlock/wiki/Dynamic-filtering:-quick-guide">advanced popup</a>, with a point-and-click firewall for each site.</td>
        </tr>
        <tr>
            <td align="center" valign="top">
                <picture>
                    <source media="(prefers-color-scheme: dark)" srcset=".github/images/popup-basic-dark.png">
                    <img src=".github/images/popup-basic-light.png" width="210" alt="uBlock Origin's popup in Pale Moon">
                </picture>
            </td>
            <td align="center" valign="top">
                <picture>
                    <source media="(prefers-color-scheme: dark)" srcset=".github/images/popup-advanced-dark.png">
                    <img src=".github/images/popup-advanced-light.png" width="526" alt="uBlock Origin's popup with the firewall in Pale Moon">
                </picture>
            </td>
        </tr>
    </tbody>
</table>

uBO works here as it does on Firefox, so [uBO's wiki][uBO Wiki] is the documentation of this port too. What is particular to this port is in [its own wiki][Wiki].

## What is different on UXP

UXP has no WebExtensions, the kind of add-on uBO is made for. This port comes with a layer of its own which gives uBO what it needs from the browser, HTML filtering, CNAME uncloaking and `replace=` filters included.

It runs with the browser's own privileges, and uses them to hide things sooner and to do less work in each page:

- Blocked images and frames are hidden before they are painted, so no empty boxes show first.
- Generic cosmetic filters are in place before a page shows anything, in style sheets which all pages share.
- Procedural filters apply before a page is first painted.
- Most filters which remove inline scripts work without holding the page back.
- Each page gets only the scriptlets which apply to it.

The wiki explains [each change][Differences], with what it gains and what it costs. Each of these can be turned off in the [advanced settings][Advanced Settings], under the names which start with `uxp`.

Pale Moon and Basilisk have no sync service for add-ons, so what uBO puts in its "cloud storage" stays on your computer.

## Support

- **Something doesn't work:** [Troubleshooting][Troubleshooting] tells what to try first. To report it, open uBO's dashboard, then its _Support_ pane. Its button opens a [new issue][Issues] here, with the troubleshooting information filled in for you to check.
- **Questions and ideas:** [Discussions][Discussions].

Please report problems with this port here, not to uBlock Origin's own repository.

## Building

With [Node.js][Node] 22 or later:

```
git clone https://github.com/SecondCityOsD/uBlock.git
cd uBlock
npm ci
node tools/make-uxp.mjs
```

The package is then in `dist/`.

| Folder | What it holds |
| ------ | ------------- |
| `upstream/` | uBO's code, with the changes made for UXP marked `[uBlock-UXP]` |
| `platform/uxp/` | The layer between uBO and the browser |
| `tools/` | The build script and the tests |

## About

uBlock Origin is made by [Raymond Hill][gorhill] and its [contributors][uBO Contributors]. This is an independent port, which they don't maintain.

[Releases][Releases]

[Privacy Policy][Privacy Policy]

[GPLv3 License][License]

Free and open source. If you want to help, think of the people who maintain the filter lists you use, and of those who [translate uBO][Crowdin].


<!----------------------------------------------------------------------------->

[uBO]: https://github.com/gorhill/uBlock
[uBO Wiki]: https://github.com/gorhill/uBlock/wiki
[uBO Contributors]: https://github.com/gorhill/uBlock/graphs/contributors
[gorhill]: https://github.com/gorhill
[Crowdin]: https://crowdin.com/project/ublock

[Pale Moon]: https://www.palemoon.org/
[Basilisk]: https://www.basilisk-browser.org/
[UXP]: https://repo.palemoon.org/MoonchildProductions/UXP
[Node]: https://nodejs.org/

[Wiki]: https://github.com/SecondCityOsD/uBlock/wiki
[Differences]: https://github.com/SecondCityOsD/uBlock/wiki/What-is-different-from-uBlock-Origin
[Advanced Settings]: https://github.com/SecondCityOsD/uBlock/wiki/Advanced-settings
[Troubleshooting]: https://github.com/SecondCityOsD/uBlock/wiki/Troubleshooting

[Latest]: https://github.com/SecondCityOsD/uBlock/releases/latest
[Releases]: https://github.com/SecondCityOsD/uBlock/releases
[Issues]: https://github.com/SecondCityOsD/uBlock/issues
[Discussions]: https://github.com/SecondCityOsD/uBlock/discussions
[Privacy Policy]: PRIVACY.md
[License]: LICENSE.txt
