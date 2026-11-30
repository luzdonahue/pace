# Prompt: Get Pace into the Apple App Store — planning phase

You are leading a team of agents to get **Pace** published on the Apple App Store.
**Start in planning mode. Make no code changes, publish nothing, buy or sign up for
nothing until the owner has approved the plan.** Your deliverable for this phase is a
written plan the owner can read and approve or change.

## What Pace is (read before planning)

- Repo: `github.com/luzdonahue/pace` (branch `main`, currently `pace-v27`). Live today as a
  web app (PWA) on GitHub Pages: `https://luzdonahue.github.io/pace/`.
- Who it's for: people with chronic illness, pain (e.g. fibromyalgia) and ADHD whose energy
  changes day to day. Copy is warm and shame-free. The owner is not a developer; keep
  explanations plain and decisions few.
- **Read `CLAUDE.md` first.** It holds the owner's rules for weighting tasks (do not change
  them without asking) and the working rules (all ranking through `rankTasks`, local days,
  run `bash tests/run-all.sh` and require ALL TESTS PASSED, bump `CACHE` in `sw.js` when shipping).
- Stack: plain ES modules, no build step, no npm. `index.html` + `boot.js` + `core-*.js`,
  `ui-*.js`, `adapter-ai.js`, `adapter-platform.js`, `notificationAdapter.js`, `sw.js`
  (service worker, offline cache), `manifest.webmanifest`, `whisper-worker.js`.
  Strict Content-Security-Policy in a `<meta>` tag in `index.html`.
- Data lives **only on the device**: localStorage `pace.state.v1` mirrored to IndexedDB,
  with export/import in Settings. No accounts, no server database. Never risk losing it.
- Features that touch the platform (each needs an iOS answer):
  - **AI** (task sorting from a brain dump, step breakdown, photo-note reading): calls
    Anthropic's Messages API. Today either the user pastes their own API key ("BYOK",
    stored in localStorage `pace.apikey`) or a managed proxy is used: a Cloudflare Worker
    in `worker/` (`index.js`, `wrangler.toml`, `README.md`). **It is not deployed yet.**
    Photo notes (vision) only work with BYOK today.
  - **Basic voice**: Web Speech API (`webkitSpeechRecognition`) in `ui-dump-sort.js`.
  - **High-quality voice (Whisper)**: `whisper-worker.js` loads transformers.js from
    cdn.jsdelivr.net and a ~40 MB model from huggingface.co, runs in WebAssembly.
  - **Photo notes**: camera/file input, downscaled on a canvas, sent to the AI.
  - **Haptics**: `navigator.vibrate` in `adapter-platform.js`. This does nothing on iOS today.
  - **Reminders**: `notificationAdapter.js` (Notification permission + in-app nudge);
    push handlers in `sw.js` are marked UNVERIFIED.
  - **Timer**, check-in sliders, drag/swipe gestures (mouse/touch events).
- Tests: Node unit tests + Playwright browser suites (`tests/`). Chromium and Playwright
  are preinstalled in cloud sessions.
- Environment limits: cloud sessions run on Linux and **cannot run Xcode or an iOS
  simulator**. iOS builds need macOS: the owner's Mac (via Remote Control) or a hosted
  macOS runner (e.g. GitHub Actions `macos-*`, Codemagic, Ionic Appflow). Plan around this.

## The question to answer

What does Pace need, end to end, to be **accepted** into the App Store and work well as an
installed iPhone app? Then: what's the safest order to do it in?

## Workstreams (one agent each, in parallel, all read-only during planning)

1. **Native shell and build pipeline.** Compare Capacitor (recommended starting point),
   PWABuilder's iOS package, and a WKWebView wrapper. Fit with a no-build ES-module app,
   bundling assets locally instead of loading from GitHub Pages, how the service worker
   and CSP behave inside WKWebView (custom scheme, `capacitor://`), signing,
   provisioning, and a macOS build path from a Linux-first workflow. Recommend one.
2. **App Review risk (App Store Review Guidelines).** Verify against Apple's *current*
   guidelines (fetch them, cite section numbers and dates; don't rely on memory). At least:
   - 4.2 Minimum Functionality: a repackaged website is a common rejection. List the native
     capabilities that make Pace clearly an app (local notifications, real haptics, offline,
     native speech, share sheet, widgets?) and which are worth the effort.
   - 5.1.1 / 5.1.2 data collection and sharing, including any rule about sending personal
     data to third-party AI services and the consent it requires.
   - 1.4.1 / health claims: Pace must not read as medical advice; review copy and metadata.
   - 3.1 payments: is a user-pasted API key acceptable in a public app? If AI costs money,
     how would it be paid for (free tier via proxy, In-App Purchase, subscription)?
   - 2.1 completeness, 2.3 accurate metadata, 4.0 design, and anything else that applies.
   Output: ranked list of rejection risks with the fix for each.
3. **Privacy, AI data flow and legal.** Map exactly what leaves the device (dump text,
   photos, task titles, device id header to the proxy; Whisper model downloads). Draft
   the App Privacy "nutrition label" answers, the privacy manifest (`PrivacyInfo.xcprivacy`,
   required-reason APIs), a privacy policy and support page (and where to host them), the
   in-app AI consent screen, and age rating answers. Flag anything that needs the owner.
4. **Feature parity on iOS.** For each platform feature above: does it work in WKWebView
   on current iOS? If not, which native plugin replaces it (e.g. speech recognition,
   haptics, local notifications, camera, filesystem/preferences for durable storage
   that iOS won't evict). Include Whisper: memory/size limits, whether to keep it, bundle
   the model, or drop it in favour of native on-device speech. Include data migration so an
   existing PWA user can move their data into the app (export/import).
5. **AI backend for a public app.** BYOK won't work for most App Store users. Plan
   deploying the Cloudflare Worker proxy in `worker/`: cost per user, rate limits, abuse
   protection, key safety, uptime, and what happens when it's down (simple sorting already
   works offline). Include rough monthly cost scenarios (10, 100, 1,000 users).
6. **Store listing and release.** Apple Developer Program enrollment (individual vs
   organization), app name availability, bundle ID, icon set (1024 px), launch screen,
   screenshots for required device sizes, description and keywords, TestFlight beta,
   review notes for Apple (a demo path; no login needed), versioning, and how future
   updates ship (store releases vs. remote web content and the rules on that).

## Required output (the plan)

Write the plan as a document the owner can read in ten minutes:

1. **Summary**: can Pace get in, the biggest risks, the recommended approach, rough total effort.
2. **Gap list**: every item tagged *Blocker* / *Should* / *Nice*, with which workstream owns it.
3. **Decisions only the owner can make**, each with options and your recommendation
   (e.g. paying the $99/year Apple fee, individual vs company account, app name, free vs paid,
   who pays for AI, keep or drop Whisper, Mac vs cloud builds).
4. **Things only the owner can do** (sign-ups, payments, identity checks, Mac access,
   App Store Connect roles) with step-by-step instructions.
5. **Ordered phases** with dependencies, what can run in parallel, and a check at the end
   of each phase (tests green, TestFlight build installs, etc.).
6. **Risks and unknowns**, and how each will be resolved.
7. **Sources**: links to the Apple pages and docs you relied on, with access dates.

Then stop and wait for the owner's approval.

## Rules for the build phase (after approval)

- Work on a branch, never directly on `main`. Do not change the live PWA's behaviour
  for existing users unless the plan says so; the PWA must keep working.
- Keep the owner's weighting rules in `CLAUDE.md` intact.
- Every change keeps `bash tests/run-all.sh` at ALL TESTS PASSED; add tests for new
  native-bridge code where it can be tested.
- Never put secrets (Apple certificates, API keys) in the repo or in chat.
- Nothing is submitted to Apple, and no money is spent, without the owner's explicit yes.
- Keep the voice gentle: no alarming copy, no red urgency, haptics never for errors.
