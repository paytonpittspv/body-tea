# Body Tea

A pink-and-black phone web app that keeps her on track with workouts, water and food, and roasts her when she slacks.

- **Today**: workout or walk progress, water bottles (2 × 32 oz), calories / protein / carbs / fiber.
- **Workout**: 6 exercises a day using only the apartment gym. Rotation: Back + Biceps + Triceps → Shoulders → Legs → Pilates Abs. The day after any night shift is a 10k-step walk day instead.
- **Food**: Cronometer-style diary with a built-in list of common foods, Open Food Facts search (type a barcode number to look up a package), custom foods and daily goals.
- **Schedule**: upload a screenshot of the work calendar and the app reads which days are nights and days, on the phone. Tap any day to fix it.
- **Roasts**: phone notifications when the walk, workout, food log or water is behind. Roast mode can be switched off in Settings.

Everything she logs stays on her phone. The notification server only stores her shift plan and whether today's boxes are checked.

## Put it online (Netlify)

Notifications need a small server piece, so host on Netlify rather than GitHub Pages.

1. In Netlify: **Add new site → Import an existing project →** this repo. The build settings come from `netlify.toml`.
2. In **Site configuration → Environment variables**, add:
   - `VAPID_PUBLIC_KEY`
   - `VAPID_PRIVATE_KEY`

   Make a pair with `npx web-push generate-vapid-keys`. Never commit the private key.
3. Redeploy.

## Put it on her iPhone

1. Open the site in Safari, tap **Share → Add to Home Screen**.
2. Open Body Tea from the home screen, tap the gear, then **Turn on** under Phone notifications and allow them.
3. Tap **Send a test**. She should hear an oink.

## How the nag times work

`public/js/nudges.js` holds the roast lines and the timetable. It assumes 7-to-7 shifts: after a night shift nothing is sent until 4 pm, and before a night shift everything is sent by 5:30 pm. `netlify/functions/nag.mjs` runs every 15 minutes and sends at most one notification per run.

## Files

- `public/` the app (no build step)
- `public/js/data.js` workouts and the food list
- `public/js/parse-schedule.js` the screenshot reader
- `netlify/functions/` notification server
