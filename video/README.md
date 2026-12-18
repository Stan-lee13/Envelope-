# Envelope, the film

A 34-second cinematic ad for Envelope, rendered from code. It is not a screen
recording: every frame is drawn by React and encoded by Remotion.

- `out/envelope-launch.mp4` — 1920x1080, 30 fps, 1020 frames, H.264
- `storyboard.json` — the written plan: acts, beats, timings, palette
- `src/film/theme.tsx` — palette and type taken from `app/globals.css`
- `src/film/scenes.tsx` — the six scenes
- `src/EnvelopeLaunch.tsx` — the cut order

## The skills this uses

Two open-source skill packs are installed at the repository root
(`.agents/skills/`, with `.claude/skills/` symlinked, and `skills-lock.json`
pinning the commits):

| Skill | Source | What it gives |
|---|---|---|
| `remotion-create`, `remotion-markup`, `remotion-render`, `remotion-best-practices` + 9 more | [remotion-dev/skills](https://github.com/remotion-dev/skills) | How to build and export a Remotion film correctly |
| `product-launch-video` | [memex-lab/product-launch-video-skill](https://github.com/memex-lab/product-launch-video-skill) | Storyboard schema, act structure, pacing, the "AI slop" checklist |
| `gemini-tts` | same repository | Voiceover, if one is added later |

Reinstall them with:

```sh
npx skills add remotion-dev/skills -y
npx skills add memex-lab/product-launch-video-skill -y
```

## The engine in this VM

This machine has no root, no `ffmpeg` and no Chromium, and Chrome cannot start
without `libglib-2.0`. Remotion renders in Chrome, so `scripts/setup-engine.sh`
fetches `chrome-headless-shell` and unpacks the missing Ubuntu libraries into
`/tmp` — no `sudo`, nothing written to the repository.

```sh
./scripts/setup-engine.sh             # once per machine
source scripts/engine-env.sh          # sets LD_LIBRARY_PATH and $CHROME
npm install
npx remotion still src/index.ts EnvelopeLaunch out/still.png --browser-executable=$CHROME
npx remotion render src/index.ts EnvelopeLaunch out/envelope-launch.mp4 --browser-executable=$CHROME --concurrency=4
```

Without `--browser-executable` Remotion tries to download its own browser and
fails on the missing libraries.

## Preview while editing

```sh
npx remotion studio src/index.ts
```

## What the film claims

Each claim is one the repository already proves (see the root `README.md`): a
PayPal hold for the whole envelope, splits that never grow, a refusal that
carries its reason, and a receipt that traces back to the owner's signature.
The last card says the film runs on the PayPal sandbox, because it does.

There is no soundtrack. Every line of the story is on screen, so the film works
muted. A music bed needs a listening pass that this environment cannot do.
