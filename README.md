# Cellular Data Map

Plan a trip across Toronto and see which route keeps the best cellular reception.

Enter a start and a destination, and the page compares several ways to get there. Each route is scored for the carrier you choose and drawn on a heatmap of estimated signal strength.

![Three routes from the CN Tower to York University, ranked by reception for Rogers](docs/screenshot.jpg)

The signal figures come from a simple model, not from measurements. See [Limits](#limits) before relying on them.

## Use it

Open `index.html` in a browser while online. Nothing needs to be installed or built.

1. Type a start and a destination (an address, a place name, or one of the listed landmarks), or use **Pick on map**.
2. Choose car, bike or walk, then **Find routes**.
3. Routes appear best reception first. Select one to see it on the map, coloured by signal strength.
4. Change the carrier, technology, frequency or environment under **Map settings**. The routes are scored again at once.

## Put it online

The site is plain files, so [GitHub Pages](https://pages.github.com) can host it free, straight from this repository:

1. Open the repository on GitHub, then **Settings** → **Pages**.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
3. Choose branch **main** and folder **/ (root)**, then **Save**.

After a minute or two the site is live at `https://yallino927.github.io/Cellular-Data-Map/`. Every later push to `main` updates it. Only the repository owner can switch this on.

## How it works

**Signal estimate.** For any point, the model finds the nearest cell of the chosen carrier and applies a standard path-loss formula:

```
RSRP = 30 dBm − path loss at 1 m − 10 · n · log10(distance) − 15 dB if indoors
```

The exponent `n` runs from 2.9 (open area) to 3.8 (downtown). On "Auto" it is chosen from how many cell sites stand within 500 m.

**Route options.** The page asks a public routing service for its own alternatives, then for one more route on each side of the straight line between the two ends. Options that double back on themselves, repeat another option, or take over 50% longer than the fastest are dropped.

**Route score.** Each route is checked every 50 m. A point scores 1 at −90 dBm or better, 0 at −125 dBm or worse, and in proportion in between. The score is the average along the route, out of 100. Routes within one point of the best score count as equal, and the fastest of them is listed first. Each route also shows the share of the trip below −110 dBm and its longest weak stretch.

## Files

| File | What it holds |
|---|---|
| `index.html` | The page and its styles |
| `js/cells.js` | The cell positions: `[longitude, latitude, carrier, is5G]` |
| `js/signal.js` | The signal model and route scoring |
| `js/routing.js` | Address lookup and route options |
| `js/app.js` | The map, the controls and the route list |
| `tests/run.js` | Tests for the model, the scoring and the route helpers |

To run the tests you need [Node.js](https://nodejs.org), nothing else:

```
node tests/run.js
```

## Limits

- **The cell data is incomplete.** Bell + Telus has 895 cells here against 1,866 for Rogers and 2,682 for Freedom, and only 72 cells of 5,443 are marked 5G. Routes scored for Bell + Telus or for 5G look far worse than real coverage.
- **Cell positions are estimates** built from phone reports, not surveyed tower locations.
- **The model is simple.** It uses the nearest cell only. Antenna height and direction, terrain and buildings are ignored, and the frequency is one setting for all cells.
- **Nothing has been checked against real measurements.**
- **Routes are picked from a handful of options.** The page does not search every possible road, so a better-covered route may exist.
- **The map, routing and address services are free public ones**, meant for light use. Route and address requests are held to one a second. A busy site should run its own: their addresses are set in `js/routing.js` (routes and search) and `js/app.js` (map tiles).

## Ideas for next steps

- A fuller cell list, with per-cell frequencies. The licensed site data published by Canada's spectrum regulator (ISED) is worth a look.
- A script that builds `js/cells.js` from the source data, so it can be refreshed or extended to other cities.
- Comparing the estimates with signal readings logged on a phone along a few routes.
- A licence for the code. There is none yet, which leaves others unsure whether they may reuse it.

## Credits

- Cell data: [OpenCelliD](https://opencellid.org), licensed CC BY-SA 4.0.
- Street map and place search: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, with search by [Nominatim](https://nominatim.org).
- Routes: [OSRM](https://project-osrm.org), hosted by [FOSSGIS](https://routing.openstreetmap.de/about.html).
