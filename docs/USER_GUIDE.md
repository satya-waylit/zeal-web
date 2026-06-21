<!-- Copyright (C) Oleg Shparber, et al. <https://zealdocs.org> -->
<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Zeal Web — User Guide

Zeal Web is an **offline documentation browser**. It keeps a personal library of programming docsets on your own device and searches them instantly — no network, no accounts, nothing leaves your machine.

![The Zeal Web welcome screen: docset rail on the left, search in the middle, reading pane on the right](img/01-welcome.png)

---

## Contents

1. [Getting started](#1-getting-started)
2. [The interface](#2-the-interface)
3. [Searching](#3-searching)
4. [Reading a page](#4-reading-a-page)
5. [Filtering and browsing](#5-filtering-and-browsing)
6. [Light & dark theme](#6-light--dark-theme)
7. [**Getting new docsets**](#7-getting-new-docsets)
8. [Working offline & installing the app](#8-working-offline--installing-the-app)
9. [Keyboard shortcuts](#9-keyboard-shortcuts)
10. [Troubleshooting](#10-troubleshooting)

---

## 1. Getting started

Open Zeal Web in your browser. The first time it loads, it sets up a small local library and a few sample docsets (Bash, Lua, Redis) so you have something to search right away. After that first load it works **completely offline** — you can disconnect from the network and everything still works.

The status line in the top-right always tells you the size of your library and that you're offline-ready, e.g. `116 symbols · 3 docsets · offline`.

To search across everything, just **start typing** — or press <kbd>/</kbd>.

---

## 2. The interface

Zeal Web has three panes:

| Pane | What it holds |
|------|---------------|
| **Left rail** | Your **Docsets** (each with its own colour) and the **Types** found across them (Function, Command, Variable, Guide, …). Click any entry to filter. |
| **Middle** | The **search box** and the live **results list**. |
| **Right** | The **reading pane** — the actual documentation page for the selected result. |

The bar above the results shows how many matches were found and how fast, e.g. `9 hits · 3.9ms`.

---

## 3. Searching

Type in the search box and results appear as you go. Search is **fuzzy**: you don't need an exact match — type the characters in order and Zeal ranks the best matches first. The matched letters **light up** in each result so you can see *why* it matched.

![Searching for "expire" — one result selected, its page open on the right](img/02-search.png)

- Each result shows a **type sigil** (the little lettered badge), the symbol name, its **type**, and which **docset** it came from.
- Results are merged and ranked across *all* your docsets at once.
- Use <kbd>↑</kbd>/<kbd>↓</kbd> to move through results — the reading pane follows your selection automatically. Press <kbd>Enter</kbd> to open, or just click.

> **Tip:** scope a search to one docset or type by clicking it in the left rail first (see [Filtering](#5-filtering-and-browsing)).

---

## 4. Reading a page

Selecting a result opens its real documentation page in the reading pane. Above the page, a slim header shows the trail — **docset / type / symbol** — and an **open-raw** button (`↗`) that opens the bare page in a new browser tab.

Inside a page you can:

- **Follow cross-links** — "See also" links and inline references jump straight to the related symbol and keep your place in Zeal.
- **Jump to a section** — results that point at a specific section open scrolled to the right anchor.

Documentation pages are shown in a **sandboxed frame**, so a docset's own page scripts can't touch the rest of the app — safe to read docsets from anywhere.

---

## 5. Filtering and browsing

- **Filter by docset:** click a docset in the rail (e.g. *Redis*). Results narrow to just that docset. Click it again to clear.
- **Filter by type:** click a type (e.g. *Command*) to show only that kind of symbol. Docset and type filters combine.
- **Browse everything:** clear the search box (press <kbd>Esc</kbd>) to list the whole library alphabetically — handy for exploring a small docset end to end.

---

## 6. Light & dark theme

Click the **◐** button in the top-right to switch between light and dark. Zeal follows your operating system's preference by default and remembers your choice. The open documentation page re-themes instantly, without reloading.

![Zeal Web in dark theme, searching Lua's "string" functions](img/04-dark.png)

---

## 7. Getting new docsets

Zeal Web reads the standard **Dash docset** format (the same `.docset` bundles used by Dash and the desktop Zeal app), so there's a large catalogue you can pull from. Adding one is a two-step process: **download a docset**, then **import its folder** into Zeal Web.

### Step 1 — Download a docset

Docsets are distributed as `.docset` bundles, usually inside a compressed `.tgz` (or `.tar.gz`) archive. Good sources:

- **Kapeli's docset catalogue** — <https://kapeli.com/docsets> (the official library: languages, frameworks, and standard libraries).
- **Dash User Contributions** — <https://github.com/Kapeli/Dash-User-Contributions> (community-maintained docsets).

Any Dash-format docset works, whether it uses the classic *Dash* index or the Apple *Core Data (ZDash)* index — Zeal Web handles both automatically.

### Step 2 — Unpack it

If you downloaded a `.tgz`/`.tar.gz`, **extract it** first. You should end up with a folder named like **`Python.docset`** (it contains a `Contents` folder inside). That `*.docset` **folder** is what you'll import.

### Step 3 — Import it into Zeal Web

In the left rail, click the **`+`** button next to **DOCSETS**:

![The "+" Add-docset button highlighted at the top of the Docsets rail](img/03-add-docset.png)

Then pick the unpacked **`*.docset` folder** from your disk. Zeal Web copies it into its local library and the new docset appears **immediately** in the rail and in search — no reload needed. It's stored on your device, so it stays available the next time you open Zeal, fully offline.

> **Which folder do I choose?** Select the folder that *ends in* `.docset` (e.g. `Python.docset`) — or a folder that contains one. If Zeal can't find a docset inside what you picked, it'll tell you.

### Browser support for import

| Browser | How importing works |
|---------|---------------------|
| **Chrome / Edge / Opera** | A native folder picker opens — choose the `.docset` folder. |
| **Firefox / Safari** | A folder-upload dialog opens instead — choose the same `.docset` folder; Zeal reads its files directly. |

In every case the files are read **locally** — nothing is uploaded anywhere.

### What about automatic downloads?

Downloading docsets *from inside the app* (browse a feed → click Install) is a feature of the upcoming **desktop version** of Zeal Web. In the browser, the manual download-and-import flow above is the way to add docsets today. (This is a browser security limitation, not a missing feature — web pages can't fetch arbitrary docset servers directly.)

---

## 8. Working offline & installing the app

Zeal Web is a **Progressive Web App (PWA)**:

- **Offline-first.** After the first load, the app and all your imported docsets live on your device. Searching and reading work with no network at all.
- **Install it.** In Chrome/Edge, use the **install icon** in the address bar (or the browser menu → *Install Zeal Web*) to run it in its own window, like a native app. It still updates itself when you're online.
- **Private.** Your library and your searches never leave your machine.

---

## 9. Keyboard shortcuts

| Key | Action |
|-----|--------|
| <kbd>/</kbd> or <kbd>⌘</kbd>/<kbd>Ctrl</kbd>+<kbd>K</kbd> | Focus the search box |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Move through results (the page follows) |
| <kbd>Enter</kbd> | Open the selected result |
| <kbd>Esc</kbd> | Clear the search (or unfocus it if already empty) |

---

## 10. Troubleshooting

**"Nothing happens when I click +, or I can't pick a folder."**

On Firefox/Safari the picker is a *folder upload* dialog rather than a native directory chooser — select your `.docset` folder there. Make sure you're choosing a folder, not a single file.

**"It says it couldn't find a docset."**

You probably selected the wrong folder or a still-compressed archive. Extract the `.tgz`/`.tar.gz` first, then pick the resulting `*.docset` folder (the one that contains a `Contents` folder).

**"My imported docset disappeared."**

Imported docsets are stored in your browser's local storage for this site. They persist across reloads, but clearing site data / browsing history for Zeal Web will remove them — you'd re-import to get them back. For long-term storage, install the app (§8); the browser is then less likely to evict its data.

**"Search feels slow on a huge docset."**

Very large docsets (tens of thousands of symbols) are heavier to scan. Typing a few more characters narrows results dramatically and speeds things up.

**A page looks unstyled or oddly themed.**

Some third-party docsets ship their own CSS that doesn't follow Zeal's light/dark theme. The content is still correct; use the **open-raw** (`↗`) button to view the page in a normal tab if you prefer the docset's native styling.
