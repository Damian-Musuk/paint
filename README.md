# AR Paint by Numbers

Turns any photo into a paint-by-numbers guide with mixing recipes for red, yellow, blue, black and white acrylics. A Meta Quest 3 will later overlay the guide on a real canvas (see the spec).

Done so far: **phase 1, website basics** and **phase 2, profiles**.

Phase 1, testable on any computer:

- Upload one or several pictures (or try the built-in sample)
- Choose the number of colours, 2 to 30, with a live preview
- Edit colour order: drag swatches, or sort light to dark / most used first
- Numbered picture with outlines, a coloured preview and the original
- Ring palette: tap a number to bring it to the top as "Working on N" and highlight its areas
- Mixing recipe for every colour, e.g. "Red 45% · Yellow 40% · White 10% · Blue 3% ≈ 9 parts red, 8 yellow, 2 white, a touch of blue"
- Download a high-resolution PNG with a colour key

Phase 2, profiles:

- Create a profile with an email and display name; the site emails a random 6-digit number
- Log in with the number (Quest: "Remember me on this headset") for viewing, painting and photos
- Log in with an emailed link for full access: settings, deleting
- Forgotten number: enter the email and it is sent again
- Pictures, colour count, colour order, last colour and status are saved to the profile
- Pictures grouped into In progress, Ready to start and Completed
- **Progress photos** of the real canvas: take one with the camera (phone, computer, or the Quest browser once the site is allowed "Headset cameras"), or upload one
- Number guessing is limited: 5 wrong tries per network and per number every 10 minutes, plus a site-wide brake

The picture maker still works without logging in; pictures then stay on the device, and are saved to the profile on login.

## How it works

| File | Job |
| --- | --- |
| `public/js/lib/quantize.js` | k-means in Lab colour space reduces the photo to N colours |
| `public/js/lib/regions.js` | smooths speckles, merges areas too small to paint, places each number at the deepest point of its area |
| `public/js/lib/pipeline.js` | runs the steps and traces outlines |
| `public/js/lib/mixing.js` | Kubelka-Munk pigment model over 31 wavelengths, searched for the best mix of the five paints |
| `public/js/worker.js` | runs the pipeline off the main thread |
| `public/js/app.js` | the page |
| `public/js/camera.js` | progress photos from the camera |
| `src/worker.js` | the API: profiles, login, pictures, photos |
| `src/schema.js` | database tables (Cloudflare D1), created by the Worker on first use |

The paint curves in `mixing.js` are estimates for typical student acrylics; exact paint names would let them be tuned (an open question in the spec).

## Run locally

`npm run dev` (Cloudflare's `wrangler dev`, with a local database and storage). Without `RESEND_API_KEY`, emails are printed in the terminal instead of sent, so you can copy the number or login link from there.

The picture maker alone also runs from any static server pointed at `public/`.

## Tests

```
npm test
```

## Deploy (Cloudflare Workers)

The repository is connected to Cloudflare Workers Builds, so every push to `main` deploys. The `paint` D1 database is linked by its id in `wrangler.jsonc`; the deploy creates the `paint-pictures` R2 bucket if it is missing, and the Worker creates its tables on its first request.

Email needs one more step: make a free [Resend](https://resend.com) account, verify the `damian-mus.uk` domain there, and add `RESEND_API_KEY` as a secret on the Worker (Cloudflare dashboard: Workers > paint > Settings > Variables and Secrets, or `npx wrangler secret put RESEND_API_KEY`). Until then, emails are only written to the Worker's logs (Workers > paint > Logs).
