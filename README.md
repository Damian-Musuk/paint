# AR Paint by Numbers

Turns any photo into a paint-by-numbers guide with mixing recipes for red, yellow, blue, black and white acrylics. A Meta Quest 3 overlays the guide on a real canvas, with a ring palette round the real palette.

Done so far: **phase 1, website basics**, **phase 2, profiles**, **phase 3, Quest VR** and **phase 4, hand palette**.

Phase 1, testable on any computer:

- Upload one or several pictures (or try the built-in sample)
- Choose the number of colours, 2 to 30, with a live preview
- Edit colour order: drag swatches, or sort light to dark / most used first
- Numbered picture with outlines, a coloured preview and the original
- Ring palette: tap a number to bring it to the top as "Working on N" and highlight its areas
- Mixing recipe for every colour, e.g. "Red 45% · Yellow 40% · White 10% · Blue 3% ≈ 9 parts red, 8 yellow, 2 white, a touch of blue"
- Download a high-resolution PNG with a colour key

Phase 2, profiles:

- Create a profile with an email and display name; the site emails a one-time 6-digit sign-in code
- Request a fresh email code for every login (Quest: "Remember me on this headset"); codes expire after 10 minutes and work once
- Every verified login has full access to settings, pictures and progress photos
- Request a new code with your email whenever you need to recover account access
- Pictures, colour count, colour order, last colour and status are saved to the profile
- Pictures grouped into In progress, Ready to start and Completed
- **Progress photos** of the real canvas: take one with the camera (phone, computer, or the Quest browser once the site is allowed "Headset cameras"), or upload one
- Code requests are limited per email and network; verification attempts are limited per email and network

Phase 3, Quest VR (Quest Browser, passthrough, hand tracking or controllers):

- **Paint in VR** button on the picture page when the browser supports immersive AR
- Line up: touch the canvas's four corners (top-left, top-right, bottom-right, bottom-left) with a fingertip and hold still for a moment, or point a controller and pull the trigger. Undo a corner, or line up again later. Touches more than 3 cm off a rectangle get a warning
- A panel of numbered colours sits beside the canvas on the palette-hand side; tap one with a fingertip and its areas light up on the real canvas while the rest dims. The recipe shows under the canvas, with Outlines and Dim others switches
- The number chosen in VR is saved as the picture's last colour, and the picture moves to In progress
- **Use a kit's colour key**: for a store-bought kit, crop its reference picture to the painted area and tap the key's swatches in order. The picture is then split into exactly the kit's colours with the kit's numbers, so highlights match the printed canvas
- **Import a kit you own**: choose the photo of the kit's colour scheme (the printed picture with its numbered swatches), mark the swatches, then add a photo of the blank printed canvas and drag its four corners into place. The canvas lines are traced (`public/js/lib/canvasimport.js`), so every printed area becomes one area with its own outline, and each area takes the kit number nearest its colour in the scheme. The scheme is fitted to the canvas automatically (overall scale and shift, then a small local shift per part of the picture). Where a number comes out wrong, **Fix numbers** lets you pick the right number and tap the area; fixes are saved with the kit. The canvas photo is stored in R2 (`PUT/GET /api/pictures/:id/canvas`).

Phase 4, hand palette (Quest):

- **Fit the palette**: after lining up the canvas, hold the real palette in the other hand and touch its outer edge at 3 points (hold still, or pull a controller trigger). A ring of numbers then sits just outside the palette's rim and follows it. Touches are kept relative to the palette hand's wrist, so the palette may move between them; if that hand is out of sight the ring is pinned where the palette is
- **Tap a number on the ring** with the brush fingertip: a click, a flash, and the ring eases round so that number sits at the top. The recipe card above the ring shows the parts and a mixing tip; inside the ring are the five paints (on the side away from the brush hand) with each one's share, a target swatch, and a dashed mixing space
- **Pin to table** keeps the ring where it is; **Hold palette** attaches it to the hand again. The ring follows the hand smoothly and stays put while tracking drops out
- **Fine-tune** the picture or the palette: arrows move 2 mm, ⟲ ⟳ turn, − + resize
- **Edit order** on the ring: tap a number, then the place to move it to; saved to the profile
- **Swap hands** for left-handed painting (also saved as the profile's hand setting)
- **Remembered setup**: the canvas line-up is kept as a persistent anchor on the headset, and its id saved with the picture (`alignment` = `{ v: 2, anchor, width, height }`). Next time the picture appears where it was, with a quick check: Looks right, Fine-tune or Line up again. The palette fit is kept on the headset (localStorage, plus an anchor when pinned). Quest Browser keeps 8 anchors per site, so the least recently used are freed. Not in private browsing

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
| `public/js/vr.js` | the Quest view: lining up, number panel, highlights, hand palette, remembered setup |
| `public/js/lib/xrmath.js` | canvas rectangle from four corners, fingertip presses, palette circle from three rim touches, ring layout |
| `public/vendor/three/` | three.js r187 (MIT), for the VR view |
| `src/worker.js` | the API: profiles, login, pictures, photos |
| `src/schema.js` | database tables (Cloudflare D1), created by the Worker on first use |

The paint curves in `mixing.js` are estimates for typical student acrylics; exact paint names would let them be tuned (an open question in the spec).

## Run locally

`npm run dev` (Cloudflare's `wrangler dev`, with a local database and storage). Set a random `LOGIN_CODE_SECRET` of at least 32 characters in `.dev.vars` for local development (for example, generate one with `openssl rand -hex 32`). Without `RESEND_API_KEY`, emails are printed in the terminal instead of sent, so you can copy the one-time code from there.

The picture maker alone also runs from any static server pointed at `public/`.

## Tests

```
npm test
```

## Deploy (Cloudflare Workers)

The repository is connected to Cloudflare Workers Builds, so every push to `main` deploys. The `paint` D1 database is linked by its id in `wrangler.jsonc`; the deploy creates the `paint-pictures` R2 bucket if it is missing, and the Worker creates its tables on its first request.

Email needs a free [Resend](https://resend.com) account, the `damian-mus.uk` domain verified there, and `RESEND_API_KEY` added as a secret on the Worker (Cloudflare dashboard: Workers > paint > Settings > Variables and Secrets, or `npx wrangler secret put RESEND_API_KEY`). Add a separate random `LOGIN_CODE_SECRET` (at least 32 characters) the same way; it is used to HMAC login codes before they are stored. Until `RESEND_API_KEY` is set, emails are only written to the Worker's logs (Workers > paint > Logs).
