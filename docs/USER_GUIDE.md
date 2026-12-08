<!-- Copyright (c) 2026 Waylit -->
<!-- SPDX-License-Identifier: MIT -->

# Zeal Web — User Guide

Zeal Web is an **offline documentation browser**. It keeps a personal library of programming docs on your own device and searches them instantly — no network, no accounts, nothing leaves your machine.

![The Zeal Web welcome screen: docset rail on the left, search in the middle, reading pane on the right](img/01-welcome.png)

---

## Contents

1. [Getting started](#1-getting-started)
2. [The interface](#2-the-interface)
3. [Searching](#3-searching)
4. [Reading a page](#4-reading-a-page)
5. [Filtering and browsing](#5-filtering-and-browsing)
6. [Light & dark theme](#6-light--dark-theme)
7. [**Adding docs**](#7-adding-docs)
8. [Working offline & installing the app](#8-working-offline--installing-the-app)
9. [Keyboard shortcuts](#9-keyboard-shortcuts)
10. [Troubleshooting](#10-troubleshooting)

---

## 1. Getting started

Open Zeal Web in your browser. It starts **empty**: the app doesn't come with any docs, so click **Browse docs** (or **Get & manage** at the top of the left rail) and add the ones you want — see [Adding docs](#7-adding-docs). Once a doc is added it works **completely offline** — you can disconnect from the network and everything still works.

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
- Results are merged and ranked across *all* the docs you've added at once. When you've added several versions of the same doc (say, Django 5.2 and 4.2), each result shows a small **version badge**.
- Use <kbd>↑</kbd>/<kbd>↓</kbd> to move through results — the reading pane follows your selection automatically. Press <kbd>Enter</kbd> to open, or just click.

> **Tip:** scope a search to one docset or type by clicking it in the left rail first (see [Filtering](#5-filtering-and-browsing)).

---

## 4. Reading a page

Selecting a result opens its documentation page in the reading pane. Above the page, a slim header shows the trail — **docset / type / symbol**.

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

## 7. Adding docs

Click **Browse docs** on the empty screen, or **Get & manage** at the top of the left rail, to open the docs dialog. There are two ways to add docs: from the **catalog**, or from a **local file**.

> **If you used an older version of Zeal Web:** docsets you installed before this update were **cleared** — the app now stores docs in a new format. You'll see a notice the first time you open it. Nothing is broken; just **add the docs you want again** (re-enable them) from the catalog, or re-import your own files.

### From the catalog

The catalog lists each doc once — Python, Django, Celery, htmx, and more — with a row of **version chips** beside it (for example `5.2`, `5.1`, `4.2`).

- **Click a chip to add that version.** The doc downloads once and is searchable right away, with no reload. Each chip shows the **download size** before you click, so you know what you're getting.
- **Click an added (highlighted) chip to remove that version.**
- You can add several versions of the same doc. Search covers every version you've added, and each is its own entry in the left rail, named like *Django 5.2*.
- **Updates are never automatic.** When a version has been republished with fixes, its chip shows an **update dot** and the doc gets an **Update** button. The copy you have keeps working until you choose to update.
- **Storage warning.** Before a download, Zeal Web checks that your device has room. If it doesn't, it tells you instead of failing partway, and you can remove a version you no longer need to free space. The dialog also shows how much storage Zeal Web is using.
- An **Installed** section lists everything you've added, including your own imported files, each with a Remove button.
- If the catalog can't be reached, the dialog says so and offers **Retry**. Docs you've already added keep working, and local import still works.

### From a local file

If you already have a Dash/Zeal **`.docset`**, you can add it yourself. Open **Get & manage**, then under **Add from local files**:

- **Add folder…** — pick an unpacked `.docset` folder (or a folder that contains one).
- **Add .zip file…** — pick a zipped `.docset`. You can also **drop a zipped `.docset` onto the left rail**.

Zeal Web converts it into its own format on your device and it appears right away in the rail and in search. Both kinds of Dash index (the classic *Dash* index and the Apple *Core Data / ZDash* index) work. Everything is read **locally** — nothing is uploaded anywhere.

> **Which folder do I choose?** Select the folder that *ends in* `.docset` (e.g. `Python.docset`) — or a folder that contains one. If Zeal can't find a docset inside what you picked, it'll tell you.

| Browser | How folder import works |
|---------|-------------------------|
| **Chrome / Edge / Opera** | A native folder picker opens — choose the `.docset` folder. |
| **Firefox / Safari** | A folder-upload dialog opens instead — choose the same `.docset` folder. The **.zip** option works the same everywhere. |

---

## 8. Working offline & installing the app

Zeal Web is a **Progressive Web App (PWA)**:

- **Offline-first.** After a doc is added, the app and all your docs live on your device. Searching and reading work with no network at all.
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

On Firefox/Safari the picker is a *folder upload* dialog rather than a native directory chooser — select your `.docset` folder there, or use **Add .zip file…** instead. Make sure you're choosing a folder (or a zip), not some other single file.

**"The catalog says it can't be reached."**

You may be offline, or the catalog may be temporarily unavailable. Press **Retry** later. Docs you've already added keep working, and local import doesn't need the catalog.

**"It says there isn't enough storage."**

Your device is short on room for that download. Remove a version you don't use (in the dialog's **Installed** section), then try again. Installing the app (§8) also makes the browser less likely to evict your data.

**"It says it couldn't find a docset."**

You probably selected the wrong folder. Pick the `*.docset` folder (the one that contains a `Contents` folder), or a `.zip` of it. A `.tgz`/`.tar.gz` archive has to be unpacked first.

**"My docs disappeared."**

Docs are stored in your browser's local storage for this site. They persist across reloads, but clearing site data / browsing history for Zeal Web will remove them — you'd add them again from the catalog or re-import your files. If you saw a notice that your installed docs were cleared by an update, that's the one-time change to the new format: add them again from the catalog. For long-term storage, install the app (§8); the browser is then less likely to evict its data.

**"Search feels slow on a huge docset."**

Very large docsets (tens of thousands of symbols) are heavier to scan. Typing a few more characters narrows results dramatically and speeds things up.

**A page looks unstyled or oddly themed.**

Some docsets you import yourself ship their own CSS that doesn't follow Zeal's light/dark theme. The content is still correct.
