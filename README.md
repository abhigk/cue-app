# Cue — Subtitle Sync

A PWA (installable web app) that syncs SRT subtitles to a movie playing
around you, with optional mic-based drift correction.

## Why a PWA and not the chat artifact

Microphone access and screen wake-lock need a real HTTPS site opened
directly in your phone's browser — not an embedded preview. Installing
this as a PWA gives you a full-screen, no-address-bar, app-like
experience on both iPhone and Android, with no app store review needed.

## 1. Get it running locally (optional, to test first)

You'll need [Node.js](https://nodejs.org) installed (v18+).

```bash
cd cue-app
npm install
npm run dev
```

Open the printed `localhost` URL on your computer to sanity-check it
before deploying.

## 2. Deploy it for free (pick one)

**Vercel (easiest)**
1. Go to https://vercel.com, sign up free
2. Drag the whole `cue-app` folder onto the Vercel dashboard, or run:
   ```bash
   npm install -g vercel
   vercel
   ```
3. Vercel detects Vite automatically and gives you a live `https://` URL

**Netlify**
1. Go to https://app.netlify.com/drop
2. Run `npm run build` locally first (creates a `dist` folder)
3. Drag the `dist` folder onto that page — you get a live URL instantly

**GitHub Pages / Cloudflare Pages** also work fine with the same
`npm run build` → deploy the `dist` folder flow, if you'd rather use
those.

## 3. Install it on your phone

1. Open the deployed `https://...` URL in **Safari** (iPhone) or
   **Chrome** (Android)
2. iPhone: tap the Share icon → **Add to Home Screen**
   Android: tap the ⋮ menu → **Install app** (or you'll get an automatic
   install prompt)
3. Launch it from your home screen icon — it now opens full-screen, no
   browser chrome, and mic + wake-lock permissions will work properly

## 4. Before you go to the theater

- Open the app once beforehand and load your `.srt` file
- Do a test run against a YouTube clip with dialogue to confirm mic
  permission is granted and drift correction is behaving
- Turn your phone brightness down and use the in-app dim slider —
  screens are very bright in a dark theater

## Notes

- The app icons in `public/` are placeholders — swap `icon-192.png` and
  `icon-512.png` for your own art if you want.
- Everything runs client-side; no backend, no data leaves the phone.
