# Instructions for AI assistants working in this repo

## Before creating any new demo

A "demo" here means writing a new `steps/*.json` step list (optionally
paired with a new `config/*.json` environment). Before writing the first
line of either, ask the user for these seven things — don't default any of
them silently. Most users driving this tool aren't developers and won't
know these are configurable at all unless asked directly in plain
language — don't rely on them knowing to dig into `meta` fields or
README tables themselves. The scenario comes first: it's what the user came
with, and it often settles the rest.

1. **The actual test scenario.** Never invent the route/flow/steps
   yourself — ask what the user specifically wants demoed. If a step in
   that scenario depends on external/asynchronous latency rather than
   normal UI rendering — a message delivery, a reply, an async job, or
   anything else whose real-world timing isn't under this tool's control —
   use a `waitFor` step (see README's "Step list format") and ask how long
   to allow before moving on, rather than relying on its 30s default. The
   default exists for ordinary UI waits; a step like "wait for the
   policyholder's reply" needs an explicit, larger `timeoutMs` because 30s
   genuinely isn't enough there.
2. **Viewport.** Offer a few concrete presets (e.g. Desktop 1440x900,
   Laptop 1280x800, Mobile 390x844) rather than just picking one.
3. **TTS voice.** `scripts/speech.ts` hardcodes `alloy` as a fallback, but
   every demo can override it via `meta.voice`. Offer quick-pick options
   rather than silently using the fallback. As of December 2026, OpenAI's
   docs say "For best quality, we recommend using `marin` or `cedar`". Good
   default quick-picks: **marin, cedar, alloy, coral** (coral as a distinct
   upbeat option alongside OpenAI's own top picks and the tool's neutral
   default). Full voice set for the model this repo uses
   (`gpt-realtime-2.1-mini`): alloy, ash, ballad, cedar, coral, echo, marin,
   sage, shimmer, verse. `fable`, `nova` and `onyx` only worked with OpenAI's
   older text-to-speech models and are refused; if an existing step list uses
   one, ask which voice to use instead. Re-check OpenAI's docs if this list
   looks stale, and update `VOICES` in `scripts/speech.ts` with it.
   After `npm run tts`, pass on any clip it says to listen to: no take of that
   line matched the script (see README's "Wording check").
4. **Backing music.** None, an existing track in `assets/`, or a new file
   the user provides. Never assume silence or auto-detect without asking.
   If they want music, also ask how loud it should be next to the voice
   (`meta.musicVolume`): **standard** (the default, well below the voice),
   **quieter** or **louder**. Tracks are balanced against the narration
   automatically, so a loud track doesn't need "quieter" to compensate. If
   they change their mind after watching, only `npm run render` is needed.
5. **Captions.** Burned-in on-screen captions, on or off (`meta.captions`).
   Default is `false` if the user doesn't care — but ask, don't silently
   default. They sit in the margin below the footage, so if the user wants
   captions with full-bleed padding, tell them each caption will overlap
   the footage's bottom edge.
6. **Framing/presentation.** How the video looks around the browser footage.
   Describe these visually, not as field names, and offer the named options.
   They're separate choices: corners have nothing to do with padding.
   - **Background** (`meta.background`): **dark** gradient (`"dark"`, the
     default), **blue to purple** (`"blue-purple"`), **sunset**, orange to pink
     (`"sunset"`), or **light** gray (`"light"`). Or their own color, gradient
     or image.
   - **Padding** (`meta.padding`): **standard** (`"standard"`, the default),
     **spacious**, twice as much (`"spacious"`), or **full-bleed**, a thin
     border (`"full-bleed"`). Or any percentage, like `"15%"`.
   - **Corners** (`meta.cornerRadius`): **standard**, slightly rounded
     (`"standard"`, the default), **rounded**, much softer (`"rounded"`), or
     **square** (`"square"`).
   - **Shadow** (`meta.shadow`): on by default; only ask if they want
     something custom, or suggest turning it off with full-bleed.

   Padding is even on all four sides for desktop and laptop sizes, because the
   tool records a shorter page to suit it: tell the user that more padding
   means less of the page is visible at once. Any of these can be changed after
   watching with only `npm run render`, but after a padding change the sides
   won't quite match until it's recorded again.

   Also ask whether the camera should **zoom in gently** on each click and
   field (`meta.zoom`: `"gentle"`) or stay on the whole page (the default).
   Turning it off or changing the amount after watching only takes
   `npm run render`; turning it on is best recorded again, since the recording
   leaves time for the camera to move.
7. **Intro/outro title cards.** Optional cards shown before/after the demo
   (`meta.introTitle`/`introSubtitle`, `meta.outroTitle`/`outroSubtitle`,
   each ~3s by default via `meta.introDurationSec`/`outroDurationSec`), plus
   an optional logo (`meta.logoPath`, staged from `assets/` — explicit path
   only, doesn't auto-detect the way `musicPath` does). Ask whether they
   want either card at all before writing any copy for them — this is
   opt-in, not a default every demo gets. `introTitle` and `outroTitle` are
   independent; a demo can have one without the other. Don't reuse
   `meta.title` as the intro card's text even though the names are
   similar — `title` is a separate, pre-existing field (just a descriptive
   label, not rendered) and conflating them would put unintended text on
   screen. This copy gets refined in the same script-review pass as
   narration (see below) — `npm run preview` prints it alongside the step
   list.

All seven map directly onto fields the tool already supports per-demo
(`meta.viewport`, `meta.voice`, `meta.musicPath`/`musicVolume`,
`meta.captions`,
`meta.padding`/`cornerRadius`/`shadow`/`background`/`zoom`,
`meta.introTitle`/`introSubtitle`/`outroTitle`/`outroSubtitle`/`logoPath`,
and the step list itself) — see README.md's "Per-demo config (meta)"
section. The gap to avoid is conversational, not technical: the tool has
always supported per-demo overrides; the failure mode is an agent picking
values for the user instead of asking.

To write the step list itself, use the `new-demo` skill
(`.claude/skills/new-demo/SKILL.md`): it visits the site, finds selectors that
work, and rehearses every step with `npm run check`.

## Script review before the expensive steps

Writing the step list is cheap; `npm run capture` (drives a real browser)
and `npm run render` (Remotion composite) are not, in time if nothing
else. `npm run check` (the rehearsal) costs nothing and comes before the
review, so the user only approves steps known to work. After drafting or
editing a `steps/*.json` file and before running `npm run tts`,
`npm run capture`, or `npm run render`:

1. Paste the full ordered narration — every step's action + narration line
   — into the chat, or run `npm run preview -- steps/<file>.json` (reads
   the step list only, makes no API calls, prints a shooting-script view
   with a rough per-step and total duration estimate) and share that
   output.
2. Wait for explicit approval or edits before running any pipeline
   command. Apply requested changes and re-preview rather than assuming a
   partial "looks good" covers the whole script.

This applies to first drafts and to edits alike — a tweaked step list gets
re-reviewed before the next `npm run capture`/`render`, not just the first
one.

## Save the take?

After `npm run render` finishes successfully, ask the user whether to
save this take to `local-renders/<name>/` as a local copy (see the
existing `grantland-v1`/`v2`/`v3`-style naming in that directory for
precedent — an incrementing suffix per attempt at the same demo). If yes,
copy `output/<demo>/final.mp4` (and `output/<demo>/timing.json` if useful
for reference) into that directory yourself. If no, leave it where it is.
`<demo>` is the step list's file name; other demos have their own folders,
but re-rendering the same demo replaces its `final.mp4`.

## Demo files stay local, not committed

`config/*.json` and `steps/*.json` are gitignored by default (see
`.gitignore`) except for the environment templates (`staging.json`,
`prod.json`), the one hand-written example (`example-flow.json`), and
public QA/test-automation practice-site configs (`saucedemo.json`,
`the-internet.json`, `demoqa.json`). Real, one-off demos
(a specific person's site, a specific narrated scenario) are personal
local artifacts — don't remove them from `.gitignore` without asking.
Finished demo videos are meant to be shared externally (e.g. YouTube), not
committed as repo assets.

## Git workflow

Never commit directly to `main`. Check the current branch before making
changes; if on `main`, create a descriptively named branch first, push it,
and open a PR rather than pushing to `main` directly.

## Code review on every PR

Review each PR before it's merged, in this order:

1. Run `npm test`, then open the PR.
2. Run a code review of the PR (`/code-review <PR#> --comment`), which
   posts each finding as a comment on the line it's about. Where practical,
   reproduce a finding before posting it.
3. Report the same findings in chat, in plain language, and **wait for the
   user to agree before fixing anything**. If there are none, say so.
4. Fix what was agreed, rerun `npm test` plus a check that reproduces each
   finding, and push to the same PR.
5. Reply to each comment with what changed and how it was checked, then
   resolve it. If the user decides against a fix, say that in the reply.
6. Leave merging to the user.
7. Once the user says it's merged: switch to `main`, pull, confirm the PR's
   commits are there, then delete the merged local branch with
   `git branch -d` (never `-D`, which skips git's check for unmerged work).
   Leave other branches, and the copy on GitHub, alone unless asked.

## Stress-testing against live third-party sites

If pointing this tool at a real external site (not your own app) for
testing: expect selector fragility (`:has-text()` can match unrelated
copy elsewhere on the page — prefer structural/positional or exact
`aria-label` selectors), expect `baseUrl` to need to be the bare origin if
the target app has a fixed subpath (`scripts/capture.ts`'s `resolveGotoUrl`
joins `path` onto `baseUrl` rather than replacing it, but confirm this fix
has landed on `main` before relying on it), and expect the target site's
own anti-abuse/rate-limiting to kick in if the same query is repeated many
times in a short window — verify actual captured frames before declaring
a capture successful, since `capture.ts` has no built-in check that an
action's result was actually correct (e.g. it won't notice if it drove
straight through a live site's own error page).
