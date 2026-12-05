# Hype Ghost design language 👻 — 4.0 "Séance"

The written philosophy behind every surface of the app. If a change doesn't fit these
principles, the change is wrong — or this document needs a deliberate update first.

3.0 reframed the product as **a director's console for a simulated room**. 4.0 gives that room
its people: the cast are **characters** — small sheet ghosts with faces, sitting in a row under
the chat — and since they now speak aloud in their own voices, the visuals show who is talking.
The streamer is still the director; the deck is still calm. The room just has someone in it.

## Principles

1. **A parlour at night, not a control panel.** The app lives next to a stream and should feel
   like a dim, warm room after dark: plum-ink surfaces (never neutral grey), opaque panels, and
   one soft **stage light** glowing up from the floor where the cast sits. The **aurora**
   (aqua → violet → rose) remains the single signature gradient. Atmosphere, never clutter.
2. **Motion has a job or it doesn't ship.** Motion that carries meaning is allowed and nothing
   else: the ghost who is talking floats up, its mouth moves while its voice plays, a new
   message rises, a flagged moment pops. No idle bobbing, no hover flourishes. Everything
   respects `prefers-reduced-motion`.
3. **Violet is the human; the cast own their colors.** `--accent` (violet by default, and
   themeable) is *you* — your messages, your primary actions, your identity. Each ghost carries
   an assignable color from the ghost palette (`aqua rose mint gold coral sky`). A ghost is
   never violet; you are never a ghost color. This separation is load-bearing, not decorative.
4. **AI is always labeled — this never bends.** Every cast message carries the `.badge-ai`
   ("🤖 AI"), identical on deck and overlay, and the overlay carries a permanent
   "simulated viewers, not real people" watermark. This is the product's ethic rendered
   visually. It is never restyled per-surface, shrunk, dimmed, or made optional.
5. **One dial beats ten sliders.** The **energy** dial is the streamer's live tone control:
   one gesture scales both cadence and mood. Raw cadence numbers still exist in Settings for
   power users, but the deck exposes the human-scale control, not the machinery.
6. **Status is ambient.** Connection state lives as small **orbs** in the top bar — a colored
   dot that quietly glows when live. No banners, no layout shift when status changes.
7. **Sentence case, and the ghost voice.** Buttons, labels, hints in sentence case
   ("Say something", "Export recap", "Add overlay to OBS"). Copy is playful but clear; the
   personas are "the cast" / "a ghost", never "the bot" or "the AI assistant". Hints talk like
   a friendly human, not documentation.
8. **The overlay is a guest on someone's stream.** It shares the color tokens but keeps its own
   bolder, text-shadowed typography for legibility over video, a transparent background, and
   zero interactivity. It renders; it never decorates. The AI badge and watermark are guests
   that always announce themselves.
9. **Emoji are the icon system.** One emoji per concept, reused everywhere, never invented
   ad hoc:

   | Emoji | Concept |
   |---|---|
   | 👻 | app identity / a ghost |
   | 🧠 | brain / model / API |
   | 📷 | stream & OBS |
   | 🎙️ | voice / mic transcription |
   | 💬 | chat behavior & cadence |
   | 🎨 | look / theming |
   | 🔧 | app plumbing |
   | 📺 | Twitch |
   | 📝 | session memory |
   | ✨ | clip-worthy moments / highlights |
   | 🤖 | AI labeling (badges, watermark) — reserved, never decorative |
   | ⚠ | warnings & system notices |
   | ✓ / ✗ | test results |

10. **Labels, not essays.** A control says what it does in a few words; the reasoning folds
    away behind a "why?" disclosure (`.why`). The long paragraph explaining a setting is real
    and worth keeping — a streamer configuring this mid-stream just isn't reading it, and a
    wall of prose makes the one control they came for hard to find. Depth on demand, never
    depth by default.
11. **Assume a competent adult.** The reader has used a computer, installed OBS, and set up a
    stream. Explain what is specific to this app or genuinely surprising — that speech-to-text
    invents filler during silence, that image cost scales with resolution, that Twitch access is
    read-only — and nothing else. Never explain a file path, what "one per line" means, or that
    a save button saves. Say a thing once: a hint and its "why?" must not restate each other,
    and reassurance ("don't worry, a real sentence is never touched") is padding, not
    information. Where a sentence can be cut without losing a fact, cut it.
12. **Nothing in the app is only a color.** Status carries a label as well as a hue (the orbs
    keep their text at every width), because a row of unlabeled dots is decoration, not status.

13. **Paint is not free.** The app runs with hardware acceleration off on purpose — it shares
    a machine, and a GPU, with OBS and a game — so every pixel is rasterised on the CPU and the
    cost grows with the window. Effects that force a repaint of a large area on every frame are
    therefore banned on anything that scrolls or sits over something that scrolls:
    **no `backdrop-filter`** on cards, feeds or bars, and **no `background-attachment: fixed`**.
    A non-scrolling background belongs on its own fixed layer (`.studio::before`). Blur is
    allowed only on a transient overlay that appears above a still page, like the command
    palette. This is not a micro-optimisation: at fullscreen these two rules were the difference
    between a 17ms frame and a 220ms one.

## Tokens ([public/theme.css](public/theme.css))

- **Surfaces:** `--bg` `--bg-2` (plum-ink base) · `--panel` (solid) · `--glass` `--glass-2`
  (raised / recessed fills) · `--glass-card` (card fill; opaque, since nothing blurs behind it)
  · `--border` `--border-strong` (lavender-tinted hairlines).
- **Text:** `--text` `--dim` `--faint`.
- **Accent (the human):** `--accent` `--accent-2` `--on-accent` `--accent-soft`
  `--accent-line`. Themeable at runtime (violet/cyan/emerald/amber/magenta) by overriding these
  five on `:root`. The streamer's own chat bubble is a solid accent fill.
- **Cast + status:** `--ghost` (default hue + AI labeling) `--on-ghost` `--ink` (the cast's
  faces — eyes and mouths on any ghost hue) `--good` `--bad` `--warn`. Per-ghost hues are
  applied via a `--gc` custom property, never hardcoded.
- **Signature:** `--aurora` (the one gradient — energy dial, moment sparks, brand marks).
- **Type:** `--font-display` **Fraunces** at full softness (`"SOFT" 100`) for titles, ghost
  names and the room's big numbers — it reads like a hand-lettered sign, not a dashboard ·
  `--font-ui` **Nunito** for everything you operate. Both are bundled in `public/fonts/`
  (OFL) and never fetched: the app must look the same offline.
- **Radii:** `--r-sm` 9 · `--r-md` 13 · `--r-lg` 18 · `--r-xl` 26 · `--r-full` 999. Primary
  buttons are pills.
- **Type scale:** 12 · 14 · 15 · 18 · 23 · 32, all × `--font-scale`.
- **Depth:** `--shadow` `--shadow-sm`. **Focus:** every interactive element shows a 2px accent
  ring on `:focus-visible`.

## The cast as characters

[public/ghosts.js](public/ghosts.js) draws every ghost: one sheet-ghost body filled with `--gc`,
and a face per archetype (curious, hype, lurker, deadpan, nerd, chaos goblin), so a ghost
looks like the same someone on the deck, in setup and in Settings. Wrap `HG.ghostSvg(archetype)`
in `.ghost-char`. `.talking` on it or an ancestor floats it up; `.voicing` swaps the resting
mouth for a moving one. The deck sets `.voicing` exactly while that ghost's audio plays (or for
a beat when speech is off). Faces are drawn in `--ink`; never give a ghost a face in the
streamer's accent, and never draw the streamer as a ghost — the human gets a plain initial.

## Structure

`theme.css` owns tokens, base elements (buttons, inputs, selects, headings), and shared
components (`.card` `.pill` `.chip` `.tab` `.result` `.badge-ai` `.orb` layout helpers).
Shared components as of the 3.1 polish pass: `.card-head` (a card's title row), `.section`
(a rule inside a long card, so a settings tab reads as one page rather than a stack of boxes),
`.setting` + `.why` (a labelled control with its explanation folded away behind a small
circular **i**, level with the label inside a `.setting`; the summary keeps its question as
text for screen readers, so pages write no markup of their own), `.seg` (segmented
control), `.empty-state`, `.toolbar` / `.spacer`, and `.kbd`. Each page's `<style>` block
contains **layout only** — the deck's stage/feed grid, the energy
dial and cast-tile treatments, the settings nav, the overlay's on-video styling. If a rule
would be useful on a second page, it belongs in theme.css.
