# Roadmap

## Goal

Automate creation of software demo videos: give general direction ("show a
user creating a project and inviting a teammate"), get back a narrated MP4 of
the *actual* product UI — not a recreated/synthetic UI. This replaces manual
screen-recording tools (Loom, Screen Studio) and the multi-take/re-edit cycle
they require.

## Design decisions

- **No third-party "AI demo agent" SaaS tools.** Most of these spin up their
  own cloud browser to drive your app. If your app requires login and you're
  testing against both prod and lower environments, that means handing
  session/prod credentials to a cloud browser you don't control. Ruled out.
- **Self-built pipeline instead**, using tools that require no new accounts
  except one TTS provider:
  - **Playwright** — real browser automation, runs locally/on your infra,
    captures genuine screen recording of the actual app (not a recreation).
  - **Remotion** — used *only* as a compositor (real footage + audio +
    captions), never to regenerate UI. An earlier attempt used Remotion alone
    and it ended up recreating the UI in React instead of showing the real
    thing — that's the specific failure mode this architecture avoids.
  - **OpenAI** (`gpt-realtime-2.1-mini`) — narration audio. It replaced
    `gpt-4o-mini-tts`, which OpenAI shuts down on January 6, 2027. Note: **API billing
    is separate from any ChatGPT subscription** — you must add a payment
    method under API billing specifically at platform.openai.com, or calls
    fail even with an active ChatGPT plan.
- **Auth approach**: one-time manual login per environment (prod/staging) via
  `auth/capture-login.ts`, saving a Playwright storageState file that's
  reused headlessly afterward. No credentials are ever scripted/typed by an
  agent. storageState files are gitignored and should be treated as
  sensitive (equivalent to a live session token).

- **Step lists come from a skill plus a script.** The `new-demo` Claude Code
  skill does what needs judgment (understanding the request, choosing steps,
  writing narration); `npm run check` does what has to be the same every time
  (running steps, finding selectors that match one thing, stopping before
  anything that sends, buys or deletes). A script alone would need its own
  paid AI connection.

## What's next

Left out of the first version of the step-list generator:

- Repairing an existing demo after its site changes.
- New tabs, embedded frames and file uploads.
- Showing a private app's login on camera, which needs a way to supply the
  password without it being in the step list.

Packaging the tool for others to install is
[#21](https://github.com/gcstaublin/demo-narrator-5000/issues/21).
