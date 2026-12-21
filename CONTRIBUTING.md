# Adding games

**Quick start**
1. Put the game's `.html` file (or a folder with an `index.html`) in `games-inbox/`.
2. Run `pnpm add-game`.
3. Read the report, make sure it works `pnpm dev`, then create a PR and we will take a look :)

## Before you start

1. Fork this repo and clone your fork.
2. Run `pnpm install`, then `pnpm exec playwright install chromium` (the browser `pnpm add-game` uses to check that the game runs).

You don't need any keys!! Your game goes into `games-upload/<slug>/`, and it's uploaded for you when your pull request is merged :)

## what should go in my PR?

- the game's file: `src/content/games/<slug>.json`
- the game itself: `games-upload/<slug>/` (and `games-upload/<slug>.mirror.json` if `pnpm add-game` made one)
- any other files `pnpm add-game` changed (for example `scripts/normalize-games/hosted-games.json`)

The game area stays empty in `pnpm dev` until your pull request is merged and the game is uploaded.

## Five ways to add a game

| Way | Command |
|---|---|
| Ask me :D | `pnpm add-game` (with an empty `games-inbox/`). Use the arrow keys to find the game on your computer, or paste a link (you can also drag the file into the terminal). Press Esc to stop, and nothing gets added. |
| One line | `pnpm add-game path/to/game.html --title "really cool Game" --category html` |
| A URL | `pnpm add-game https://example.com/game/`: iframe. A CodePen pen becomes a CodePen embed, a `.swf` URL a Flash game, and a ROM URL (`.nes`, `.gba`, `.z64`, …) a hosted EmulatorJS page. |
| Inbox | put files in `games-inbox/`, then `pnpm add-game`.|
| GitHub | upload files into `games-inbox/` on github.com (only if you can push to this repo). See "GitHub drop-in" below. |

With no options, it only asks about things it isn't sure of, and only when you run it in a terminal. :p

### Options

| Option | What it does |
|---|---|
| `--title "…"` | the name shown in the nav |
| `--category html\|codepen\|flash\|retro\|minecraft` | which nav section it goes in |
| `--slug some-name` | the last part of the address (`/games/<folder>/<slug>`). Lowercase letters, digits and `-`. beware! the slug can NOT be changed. |
| `--kind flash\|emulated\|port\|unity\|html5\|loader\|unknown` | override the game type if needed |
| `--thumbnail <URL or image file>` | image used for the home page spotlight (copied to `public/img/games/`) |
| `--description "…"` | short text for the home page spotlight |
| `--alias "…"` | another name people might search for, like a common spelling. |
| `--featured` | put it in the home page spotlight (see below) |
| `--popular <rank>` | add it to "most popular" at that rank (1 = top). Games already at that rank or below move down one. |
| `--core <name>` | EmulatorJS core for a ROM (`nes`, `snes`, `gb`, `gba`, `n64`, `nds`, `segaMD`, …). Guessed from the file extension; needed for `.zip`, `.7z`, `.bin` and `.iso`. |
| `--raw` | upload the file exactly as it is: no clean-up at all (please make sure you know what your doing) |
| `--no-render-check` | skip the render check (for games that need a login, a gamepad, etc) |
| `--replace` | update a game that's already on here (give its `--slug`). |
| `--dry-run` | show what would happen on upload and write nothing |
| `--yes` | never ask :p |
| `--no-build` | skip the build at the end (only do this if you KNOW what you are doing!) |

## Fixing things afterwards

things about a game lives in `src/content/games/<slug>.json`.

- **Title:** change `"title"`.
- **Category:** change `"category"` **and** the folder in `"path"`. The folders are `html`, `codepen`, `flash`, `retroclassic-mostly-emulated` and `minecraft`. If you only change the category, the build stops and tells you the category has games in two folders.
- **Search names:** `"aliases": ["among us"]` lets search find a game by another name. See "Help people find a game" below.
- **Hide it:** add `"hidden": true`. then the game wont show in nav sections or the homepage
- **Nav position:** `"order": 3` puts it 4th in its section (`0` is first). Games without `order` come after the ordered ones

## Help people find a game!

Searched for a game and it didn't show up, even though it's on the site? You can give it another name that only search uses no coding needed :)

### In your browser (nothing to install)

1. On the `next` branch, open the game's file in [`src/content/games/`](src/content/games/) (emulators are in [`src/content/emulators/`](src/content/emulators/)). It's usually named like the end of the game's address: `/games/html/amoung-us` is `amoung-us.json`.
2. Click the pencil. If GitHub asks to make a fork (your own copy), say yes! :3
3. Add an `"aliases"` line under the title. Don't forget the comma at the end!

   ```json
   "title": "Amoung us",
   "aliases": ["among us"],
   ```

   More than one? Put commas between them: `["among us", "amogus"]`. If the game already has `"aliases"`, add yours to that list.
4. Click **Commit changes** (or **Propose changes**), then open a pull request into `next`.

### With a clone

Run `pnpm add-alias`

```
pnpm add-alias "amoung us" "among us"
```

Then commit the file it changed and create a PR

### What makes a good name?

- the usual spelling ("among us" for "Amoung us")
- the long or short version ("five nights at freddy's" for "FNAF", "pvz" for "Plants VS Zombies")
- with or without a space ("html 5b" for "HTML5b")

You can skip capitals, accents and apostrophes, search already ignores those. And PLEASE only use names for that game, so people find what they're looking for!

## What's new, featured and popular

- **What's new:** every visible game with an `"added"` date is listed as "added <game>" where the change log says `<new-games>` (see below)
- **Featured:** `"featured": true` replaces the current spotlight on the home page with that game
- **Popular:** `"popular": 2` puts it 2nd in "most popular" on the home page. `"popularLabel"` changes the text shown there.

## Writing the change log

The whole what's new page is one file: [`src/content/whatsnew.md`](src/content/whatsnew.md). You can edit it right on GitHub with the pencil, or run `pnpm dev` and watch the page change when you save.

**New release:** add a `#` line above the newest one and write under it. The top release is open on the page and the title says its version. The others fold up under "old releases" by themselves.

```
# 2027.1

## Features/Games added
hi this is **bold** and <b>this too</b>
<red>very important</red> [Slope](/games/html/slope) got faster
<new-games since="2027-01-05">

## Fixed
fixed bugs :D
```

Every line is its own line on the page. 

| | Short | HTML |
|---|---|---|
| heading | `## Fixed` | `<h2>Fixed</h2>` |
| small heading | `### New games` | `<h3>New games</h3>` |
| bold | `**bold**` | `<b>bold</b>` |
| italic | `*italic*` | `<i>italic</i>` |
| crossed out | `~~oops~~` | `<s>oops</s>` |
| link | `[Slope](/games/html/slope)` | `<a href="/games/html/slope">Slope</a>` |
| list | `- thing` | `<ul><li>thing</li></ul>` |

- **Colors:** `<red>text</red>`. There's `accent`, `red`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink` and `gray`, each picked so you can read it on all three themes. `white` and `black` are the same everywhere. To change one or add your own, edit [`src/data/text-colors.json`](src/data/text-colors.json).
- **Any other color:** `<color is="#ff8800">text</color>`. Check that you can read it on every theme!
- **Size and font:** `<big>`, `<small>`, `<font face="Comic Sans MS">text</font>`
- **Many lines at once:** put `<red>` and `</red>` on their own lines around them.
- **New games:** `<new-games since="2027-01-05">` lists the games added with `pnpm add-game` since that day. The release before it stops there.
- **The text that folds out under the version title** is whatever is above the first `#` line.

Forgot to close a tag or made a typo? The build will fail and tells you the line, 

## Writing the news

The "News" box on the home page is one small file: [`src/content/news.md`](src/content/news.md). Same deal as the change log, edit it on GitHub with the pencil or with `pnpm dev` open.

```
# happy december!
cozy up! :) we added new games

# say hello to fort.android
it is <green>almost</green> here! see [whats new](/whatsnew)
```

A `#` line starts a new post and the top one shows first. Bold, links, colors and the rest work like in the table above (only `<new-games>` doesn't). To take a post down, delete it.

## GitHub drop-in

This one is for people who can push to this repo or for users that dont feel like cloning :p

Upload `.html` files (and optional same-name `.json` files) into `games-inbox/` on any branch except `main`. The "Add games from games-inbox" workflow runs `pnpm add-game --ci`, pushes a branch `add-game/<slug>-<run>`, and opens a pull request into `next`!
 If it was unsure about anything (or the upload was skipped), the pull request gets the `needs-input` label and lists what to check
