# demo-narrator-5000

Describe a demo in plain English and get back a narrated, branded video of your
*actual* product UI — no synthetic recreation, no manual screen recording.

Pipeline: **your description → step list, written by Claude Code and rehearsed →
TTS narration + timing → Playwright capture (paced to narration) → Remotion
composite (real footage + voiceover + music + captions) → MP4**

[![Watch a narrated demo](docs/demo-thumbnail.jpg)](https://youtu.be/n7sWLkSmlEE)

*Made with this tool from a plain-English request: buy a backpack and a fleece
jacket on Swag Labs, a public practice store. Claude Code wrote the steps and
narration, and every step was tested on the site.*

## How it works

You say what the demo should show, such as "add a backpack to the cart and check
out". [Claude Code](https://claude.com/claude-code) asks how the video should
look and sound, visits the site, and writes a **step list**: each action to take
(click here, type this, scroll there) and the narration to go with it. It
rehearses the steps to make sure they work, then shows you the script. Once you
approve it:

1. **Narration comes first.** Each step's narration text is sent to OpenAI,
   which generates a spoken audio clip for it. Every clip is checked against
   the script (see [Wording check](#wording-check)) and timed
   — a five-second sentence gets a five-second budget — and those timings
   become the schedule the rest of the pipeline follows.
2. **Playwright drives the real app.** A headless Chromium browser opens
   your actual product — not a mockup or recreation — and performs each
   step for real (clicking, typing, scrolling, navigating) while recording
   the screen. Each action is paced to last as long as its narration clip,
   so a step with a longer explanation gets more on-screen dwell time and a
   quick aside gets less.
3. **Remotion assembles the final video.** The raw screen recording, the
   narration voiceover, optional background music, and captions (derived
   from the same narration timing) are composited together into one MP4.

The result is a narrated, captioned demo of your actual product, without
anyone manually recording a screen or hand-timing a voiceover to it.

## Prerequisites / setup checklist

- [ ] [Claude Code](https://claude.com/claude-code), to make demos from a
      description. Not needed if you write step lists by hand.
- [ ] Node.js 22+
- [ ] `npm install` in this directory (installs Playwright, Remotion, ffmpeg wrapper, etc.)
- [ ] `npx playwright install chromium`
- [ ] `ffmpeg` installed and on PATH (`brew install ffmpeg` / `apt install ffmpeg`)
- [ ] Create your own `.env` file — run `cp .env.example .env`, then open
      **`.env`** (not `.env.example`) and paste in your real `OPENAI_API_KEY`.
      - **`.env.example` is committed to git; `.env` is not.** Never put a
        real key in `.env.example` — anything written there is public the
        moment you push. `scripts/tts.ts` will refuse to run and tell you
        what's wrong if you skip this step or edit the wrong file.
      - **Important:** OpenAI API billing is separate from any ChatGPT
        subscription. Even if you already pay for ChatGPT Plus/Team, you must
        add a payment method under **API billing** specifically at
        platform.openai.com/settings/organization/billing. If the TTS step
        fails with a billing/quota error, this is almost always why — check
        API billing, not your ChatGPT plan.
- [ ] Auth setup per environment (see `auth/README.md`) — one-time manual
      login per env (prod / staging) to capture a Playwright `storageState`
      file. These files contain live session cookies: keep them out of git
      (already covered by `.gitignore`) and treat them like credentials.

## Usage

**The easy way:** open this folder in Claude Code and describe the demo, e.g.
*"Make a demo of saucedemo: add a backpack to the cart and check out."* Claude
asks how you want it to look and sound, visits the site to work out the steps,
rehearses them, and shows you the script before anything is paid for. See
[Rehearsing](#rehearsing).

The commands behind it, where `steps/my-demo.json` stands for your own step list:

```bash
# (optional, free) Rehearse the steps on a test site
npm run check -- steps/my-demo.json

# 0. (optional, free, instant) Preview the narration script before
#    spending anything on TTS/capture/render
npm run preview -- steps/my-demo.json

# 1. Generate narration audio + timing from a step list
npm run tts -- steps/my-demo.json

# 2. Capture the real UI, paced to match narration timing
npm run capture -- steps/my-demo.json

# 3. Composite: real footage + voiceover + music + captions -> final MP4
npm run render -- steps/my-demo.json
```

`npm run preview` reads only the step list JSON — no OpenAI/Playwright/
Remotion calls — and prints each step's action + narration line with a
rough duration estimate, so you can sanity-check the whole script before
running anything that costs time or money.

The finished video lands in `output/<demo>/final.mp4`, where `<demo>` is the
step list's file name: `steps/my-demo.json` → `output/my-demo/final.mp4`.

`steps/example-flow.json` shows what a step list looks like. It's for a made-up
app, so it can be previewed but not rehearsed or recorded.

**Each demo has its own folder.** Everything generated for a demo (narration
clips, recording, timing, final video) stays in `output/<demo>/`, so you can
have several on the go without one overwriting or mixing with another. Pass
the same step list to all three commands. Re-running a command for the same
demo does replace that demo's earlier output, so copy `final.mp4` elsewhere
if you want to keep a take. Two step lists with the same file name in
different folders would share an output folder.

**Unchanged narration is reused.** Re-running `npm run tts` only generates
lines that are new or edited, so the rest cost nothing and keep sounding the
same. Changing `meta.voice` regenerates every line; switching back reuses the
earlier clips. Moving or renaming steps doesn't regenerate anything. If a run
fails part-way, the clips it finished are kept for the next try. Clips made
before the switch to `gpt-realtime-2.1-mini` aren't reused, so that one demo
never mixes two models' voices.

To get a fresh take of a line without changing its text, delete its clip and
run `npm run tts` again. The run prints each reused clip's file name; delete
the whole `output/<demo>/audio/` folder to redo them all. If that run fails,
the demo can't be rendered again until `npm run tts` succeeds. After any
`npm run tts`, run `npm run capture` again before rendering.

### Wording check

The voice comes from a conversational model (`gpt-realtime-2.1-mini`), which
OpenAI warns may not say a line word for word. So a second model, which isn't
shown the script, writes down what it hears in each new clip. If that differs
from the script by more than punctuation or spelling out a number, the line is
read again, up to three times.

If no take matches, the closest is kept and `npm run tts` lists it at the end
with what was heard. Listen to it: unusual names are often read correctly but
written down differently. The reminder repeats on every run. If the clip sounds
right, delete the `.heard.txt` file beside it to stop it; if not, delete the
clip and run `npm run tts` again, or reword the line.

## Rehearsing

```bash
npm run check -- steps/<file>.json [--env <env>] [--page] [--allow <step-id>]
```

Runs every step in a hidden browser, with no narration, recording or cost, and
stops at the first one that doesn't work, saying why. It uses the same code as
the recording. A selector has to match exactly one thing, and a step's
`expect` has to appear after the step and not before it.

When it stops, or with `--page`, it lists the page's controls and headings,
each with a selector that was tried and matches only that. It prefers test
labels, then ids, then visible names, and marks selectors likely to break
later as fragile. A picture goes to `output/<demo>/check.png`. What's typed
into fields is never printed, though the picture shows it (passwords as dots).

**The clicks are real**, so:

- It only runs on environments whose `config/<env>.json` has
  `"testSite": true`. Add that to test, staging and practice sites, never a
  live one. It also stops if the browser ends up on a different site.
- It stops before a step marked `"makesChanges": true`, and before unmarked
  buttons with names like "Send" or "Place order", until you allow that step
  by its id: `--allow <step-id>` (separate several with commas). Every run
  with it allowed does the step again, and so does the recording. Mark such a
  button `"makesChanges": false` if it's harmless. The names it knows are
  English, so do mark steps yourself.

If a saved login has expired, it says so and gives the command to sign in
again. Steps can't reach inside embedded frames or follow new tabs; the check
points out both.

## Step list format

Each entry in a `steps/*.json` file's `steps` array is one browser action.
`narration` is optional — omit it for silent/setup actions (the capture
still runs, it just doesn't get a caption or narration-length dwell time).
`postDelayMs` adds extra dwell time after the action, on top of whatever the
narration clip's length already provides.

Four more settings work on any step:

- `expect`: a selector for something that must appear once the step has
  worked, such as an order confirmation. If it doesn't appear within 10
  seconds (or the step's `timeoutMs`), both the rehearsal and the recording
  stop there instead of carrying on with the wrong thing on screen.
- `makesChanges`: `true` if the step sends, buys or deletes something. The
  [rehearsal](#rehearsing) won't do it without permission. The recording
  always does it.
- `zoom`: what the camera does here when `meta.zoom` is on. `false` shows the
  step on the full page. A selector zooms in on that instead of the step's own target, once
  the step is done, such as a message that appears after a click.
- `cameraPause`: `false` if this step can't wait for the camera, because what it
  uses is only there briefly, like Undo in a pop-up message. The camera may then
  not get there in time.

| action   | fields                          | does |
|----------|----------------------------------|------|
| `goto`   | `path`                          | Navigate to `path`, resolved against the env's `baseUrl`. |
| `click`  | `selector`                      | Click the element matching `selector`. |
| `fill`   | `selector`, `value`             | Replace the text in the element matching `selector` with `value`, typed visibly at about 12 characters a second. Longer values are sped up to take 3 seconds, or as long as the step's narration if that's longer. Pickers (dates, times, colors, sliders) are set in one go. |
| `wait`   | `ms`                            | Pause for `ms` (default 500), no page interaction. |
| `waitFor` | `selector`, `timeoutMs` (optional), `required` (optional) | Wait for the element matching `selector` to become visible, up to `timeoutMs` (default 30000). Unlike `wait`, this moves on as soon as the condition is met instead of always burning the full duration — and by default it never throws: if the element doesn't show up in time, a warning is logged and the demo proceeds anyway. Set `required: true` for preconditions where proceeding without it would just produce a broken recording further downstream (e.g. confirming a login actually succeeded before continuing) — this aborts the capture immediately with a clear error instead of failing later with a confusing, unrelated-looking timeout. |
| `scroll` | `amount`, `x`, `y` (all optional) | Scroll the page by `amount` px (default 400) via a mouse wheel event at `(x, y)` — defaults to roughly the left-third of the viewport, useful for pages with independently-scrolling panels. |
| `hover`  | `selector`, `ms` (optional)      | Move the mouse over the element matching `selector` and dwell for `ms` (default 1000) — long enough for a CSS `:hover` transition (image zoom, tooltip, dropdown reveal) to actually play out on camera. |
| `select` | `selector`, `value`             | Choose an option in a `<select>` element matching `selector`, by option `value`. Unlike `fill`, which only works on `<input>`/`<textarea>`/`[contenteditable]` elements. |

`config/<env>.json`'s `storageStatePath` is optional — omit it (or leave it
`null`) for public pages that don't need a login session.

### Per-demo config (`meta`)

A step list's `meta` object can set config for that specific demo. These are
resolved once by `npm run tts` and written into the demo's `timing.json`, which
`capture.ts`, `prepare-assets.sh`, and the Remotion composition all read from
— so there's one place downstream steps look for "what this demo actually
asked for," instead of duplicated or hardcoded values that can drift out of
sync with each other.

| field        | fallback when omitted                              |
|--------------|-----------------------------------------------------|
| `env`        | the `--env` CLI flag, or `"staging"` if neither is set — see note below |
| `voice`      | `alloy` — or `marin` or `cedar` (OpenAI's picks for quality), `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse` |
| `viewport`   | the env's `config/<env>.json` viewport. On desktop sizes the height is adjusted for even padding (see below) |
| `musicPath`  | auto-detects a single `.mp3`/`.wav`/`.m4a` in `assets/`, or silence if none |
| `musicVolume` | `"standard"` — how far below the narration the music plays: `"quieter"`, `"standard"`, `"louder"`, or a number of decibels (see below) |
| `userAgent`  | the env's `config/<env>.json` `userAgent`, or a real desktop Chrome UA (built from the actual bundled Chromium version, not a hardcoded string) |
| `background` | `"dark"` — or `"blue-purple"`, `"sunset"`, `"light"`, a CSS color or gradient, or an image's path (see below) |
| `padding`    | `"standard"` (10%) — or `"spacious"` (20%), `"full-bleed"` (about 3%), a percentage like `"15%"`, or a number of pixels on each side (see below) |
| `cornerRadius` | `"standard"` (12px) — or `"square"`, `"rounded"` (32px), or a number of pixels |
| `shadow`     | `true` (drop shadow under the footage) |
| `zoom`       | `"off"` — or `"gentle"`, or a number up to 3, to zoom in on each click and field (see below) |
| `captions`   | `false` — burned-in on-screen captions, timed off each step's narration. Shown one line at a time in the margin below the footage; with `padding` under about 72 pixels (`"8%"`), the line overlaps the footage's bottom edge |
| `introTitle` / `introSubtitle` | no intro card — set `introTitle` to add one (subtitle is optional) |
| `outroTitle` / `outroSubtitle` | no outro card — set `outroTitle` to add one (subtitle is optional) |
| `introDurationSec` / `outroDurationSec` | `3` (seconds) — only applies if the matching card is shown |
| `logoPath`   | no logo — a path to an image file, shown above the title on both cards if set |

Unlike the rest of this table, `env` isn't resolved by `npm run tts` into
`timing.json` — it's read directly from the step list by
`npm run capture`, since which environment to load has to be known before
`capture.ts` can even find `config/<env>.json`. The `--env` CLI flag always
wins if passed; `meta.env` is only the default used when the flag is
omitted.

The final video is always rendered onto a fixed 1920x1080 canvas,
regardless of the captured viewport — the real footage is scaled (never
cropped) to fit inside that canvas minus `padding` on each side, so it
reads as a produced demo with room around it rather than a raw full-bleed
screen recording.

A `padding` percentage is how much of the video's width the left and right
padding take up together, so `"10%"` is 5% (96 pixels) on each side. To make the
top and bottom match the sides, desktop and laptop sizes are recorded at
whatever height suits the padding: 1440x900 becomes 1440x740 with `"standard"`
padding and 1440x652 with `"spacious"`. The width, and so the page's layout,
stays the same. Phone and tablet sizes (less than 1.5 times as wide as they are
tall, or under 600 pixels tall) are recorded exactly as given, so their padding
isn't even.

`background` is one of the names in the table, a CSS color or gradient (e.g.
`"#101820"` or `"linear-gradient(...)"`), or a path to an image file. On a light
background, title cards get dark text and the shadow is softer. That goes by the
hex colors in the CSS, so an image, or a color written another way, counts as
dark.

`background`, `padding`, `cornerRadius` and `shadow` are read from the step list
at render time, so changing them only takes `npm run render`. The exception is
even padding: after changing `padding`, the sides won't match the top and bottom
until you run `npm run tts` and `npm run capture` again. The render says so.

Viewport is a per-demo decision more than a per-environment one — the same
staging environment might back both a desktop demo and a phone-sized one —
so `meta.viewport` wins over the environment default when both are set.

`musicPath` has three distinct states, useful if `assets/` holds more than
one track (say, `chill.mp3` and `techno.mp3` for different demos):
- **omitted** — auto-detect a single track in `assets/`
- **set to a path**, e.g. `"assets/chill.mp3"` — use that exact file
- **set to `null`** — explicitly no music for this demo, silence, and
  skip auto-detection (so having other demos' tracks sitting in `assets/`
  doesn't accidentally pull one in)

`npm run render` measures how loud the narration is, and the part of the music
that the video plays, then sets the music a fixed distance below the voice, so a loud track and a soft one end
up at about the same level. `musicVolume` sets that distance: `"standard"` is
20 decibels, `"quieter"` 26 and `"louder"` 14. A number sets it exactly, and
higher is quieter. A track is never played louder than the original file.
Unlike most of this table, it's read from the step list at render time, so
after changing it you only need `npm run render`.

`zoom` moves the camera in on each step's target as it's used, then back out to
show the result. It always pulls back to the full page before going to the next
target, except that the fields of a form share one view, along with any button
already in it. A new page always starts in full, and is only zoomed into once
something happens on it. The cursor sets off first and the zoom follows it, so
it's clear where the camera is going. With `zoom` on, `npm run capture` pauses for up to about
two seconds where the camera needs time to get from one target to the next.
`"gentle"` makes the page up to 1.35 times larger; a number sets that exactly.
Big targets are enlarged less, so they stay in view. The recording isn't any
sharper up close, so high numbers look soft. Like `musicVolume`, it's read at
render time, so changing it only takes `npm run render`, as does setting a
step's own `zoom` to `false`. But footage recorded with it off has no such
pauses, so targets in quick succession are then shown on the full page instead;
record again to zoom in on them all. Pointing a step's `zoom` at something else takes a
new recording, because that has to be measured on the page. Recordings made
before this setting existed can be zoomed too, but less exactly: they lack the
size of each target, and only the more obvious page changes are noticed.

`capture.ts` also writes back whichever viewport it actually used, so the
Remotion composition is always sized to match the real recording rather than
a value that has to be kept in sync by hand.

`introTitle`/`outroTitle` each independently gate a full-screen title card
(centered title + optional subtitle, fading in with a slight scale-up over
the card's first ~0.7s, then holding) shown before/after the captured demo
— setting one doesn't imply the other. Both share `logoPath` (an image
shown above the title on whichever card(s) are active) and default to a
3s hold, overridable per-card via `introDurationSec`/`outroDurationSec`.
Unlike `musicPath`, `logoPath` is explicit-path-only — it won't auto-detect
an image sitting in `assets/`, since accidentally picking the wrong image
as a logo is a lot more visible than picking the wrong background track.
Note that `title` (used only as a label in `npm run preview`'s header) is
a different field — `introTitle` does not fall back to it, so setting
`title` alone never adds an intro card.

By default Playwright's Chromium reports an automated/headless User-Agent,
which some target apps' client-side browser-detection flags as unsupported
mid-recording — set `meta.userAgent` (or `userAgent` in `config/<env>.json`
for an env-wide default) to override it with a specific UA string if the
built-in desktop Chrome default still gets flagged.

If a target app's browser detection still flags Playwright even with a
spoofed UA — some checks look past the UA string at engine-level signals
that only real Chrome has — set `browserChannel: "chrome"` in that env's
`config/<env>.json` to make `capture.ts` launch real Chrome instead of
bundled Chromium (still headless, no other behavior change). This is
opt-in per environment and unrelated to `auth/capture-login.ts`'s
`chromeUserDataDir` (see `auth/README.md`) — that one launches a headed,
persistent-profile Chrome for interactive login capture; this one launches
a headless, throwaway Chrome for the recording itself.

## Tests

```bash
npm test
```

Runs the real pipeline (narration → capture → render) against a small local
page, then measures the finished video: narration and click ripples have to
line up with what happens on screen, and the cursor has to land on its
target, even with a slow page load, a button that's slow to enable, and a
field that never stops moving. It also checks that text is typed at a readable
speed and ends up right in different kinds of field, that captions don't cover
the footage, that music plays the set distance below the voice, that the
padding is even on every side, that the
camera zooms in on the right thing without leaving the page, that a failed
narration run leaves the previous one intact, that unchanged narration is
reused, that two demos made at the same time stay separate, and that
out-of-date narration or footage is refused. The rehearsal is checked against
pages with lookalike buttons, a click that does nothing, an expired login and
more.

It takes about three minutes and needs Chromium and `ffmpeg` from the setup
checklist, but no `.env`: narration is replaced with generated noise, so
OpenAI is never called. Everything runs in a temporary copy, so your own
demos in `output/` aren't touched. If a full-pipeline check fails, that copy
is kept and its path printed so you can watch the video.

GitHub runs the same tests on every pull request
(`.github/workflows/test.yml`). If they fail there, the video is attached to
the run as `failed-test-video`.

## Directory guide

- `config/` — per-environment settings (base URL, storageState path). No secrets committed.
- `steps/` — step list JSON files, one per demo, written by Claude Code or by hand.
- `.claude/skills/new-demo/` — instructions Claude Code follows to turn a description into a step list.
- `scripts/check.ts` — rehearses a step list (see [Rehearsing](#rehearsing)); `scripts/page-listing.ts` finds the selectors it suggests.
- `scripts/steps.ts`, `scripts/session.ts` — what each step does, and the browser it runs in. Shared by the rehearsal and the recording.
- `scripts/preview-script.ts` — free, instant narration script preview (no API/browser calls) for reviewing a step list before running the real pipeline.
- `scripts/tts.ts` — narration generation + timing measurement.
- `scripts/speech.ts` — the OpenAI requests: reading a line aloud and transcribing it. The models and available voices are set here.
- `scripts/wording.ts` — compares what was heard with the script.
- `scripts/capture.ts` — Playwright runner, paced to narration timing.
- `scripts/music.ts` — how loud the music plays, given the track and narration; `scripts/music-volume.ts` runs it for `npm run render`.
- `scripts/sync-mark.ts` — lines the recording up with the clock, using a flash that's trimmed off again.
- `scripts/look.ts` — the named backgrounds, padding and corners, and the recording shape that suits the padding; `scripts/look-settings.ts` runs it for `npm run render`.
- `scripts/observe.ts` — notes where and when each step acts, for the cursor and camera, and pauses for them; shared by the recording and the rehearsal.
- `scripts/typing.ts` — how fast `fill` steps type.
- `scripts/zoom.ts` — the camera zoom settings; `scripts/new-views.ts` finds new pages in the footage, and `remotion/src/camera.ts` plans the movement (and `remotion/src/cursor.ts` the cursor's).
- `remotion/` — compositing project; imports the *real* captured video as background.
- `output/` — gitignored; one folder per demo with everything generated for it.
- `test/` — automated tests, plus the local page and stand-in narration they use (see [Tests](#tests)).
- `auth/` — one-time login scripts to produce storageState files (gitignored output).

## Current status

Describe a demo to Claude Code and it writes and rehearses the step list.
Writing one by hand works too; `steps/example-flow.json` shows the format, for
a made-up app. See [ROADMAP.md](ROADMAP.md) for design decisions and what's
next.
