# AR Paint by Numbers

Turns any photo into a paint-by-numbers guide with mixing recipes for red, yellow, blue, black and white acrylics. A Meta Quest 3 will later overlay the guide on a real canvas (see the spec).

This is **phase 1: website basics**, testable on any computer:

- Upload one or several pictures (or try the built-in sample)
- Choose the number of colours, 2 to 30, with a live preview
- Edit colour order: drag swatches, or sort light to dark / most used first
- Numbered picture with outlines, a coloured preview and the original
- Ring palette: tap a number to bring it to the top as "Working on N" and highlight its areas
- Mixing recipe for every colour, e.g. "Red 45% · Yellow 40% · White 10% · Blue 3% ≈ 9 parts red, 8 yellow, 2 white, a touch of blue"
- Download a high-resolution PNG with a colour key

Everything runs in the browser; no pictures leave the device yet. Profiles, saving and the Quest come in later phases.

## How it works

| File | Job |
| --- | --- |
| `js/lib/quantize.js` | k-means in Lab colour space reduces the photo to N colours |
| `js/lib/regions.js` | smooths speckles, merges areas too small to paint, places each number at the deepest point of its area |
| `js/lib/pipeline.js` | runs the steps and traces outlines |
| `js/lib/mixing.js` | Kubelka-Munk pigment model over 31 wavelengths, searched for the best mix of the five paints |
| `js/worker.js` | runs the pipeline off the main thread |
| `js/app.js` | the page |

The paint curves in `mixing.js` are estimates for typical student acrylics; exact paint names would let them be tuned (an open question in the spec).

## Run locally

Any static file server works, for example `npx serve .` then open the printed address.

## Tests

```
npm test
```

## Deploy

Cloudflare Pages, connected to this repository: no build command, output directory `/`.
