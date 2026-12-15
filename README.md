# Snowmap

A 3D map of simulated snow conditions, built on SLF's SNOWPACK model. Proof of concept for
Davos – Weissfluhjoch / Parsenn, Switzerland.

**This is model output for exploring the snowpack, not an avalanche forecast.** Read the
[SLF avalanche bulletin](https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/) before
going into avalanche terrain.

## How it works

1. **Weather input**: five IMIS automatic stations from the SLF measurement data service:
   WFJ2 Weissfluhjoch 2536 m, DAV3 Hanengretji 2455 m, PAR2 Kreuzweg 2290 m, KLO2 Madrisa 2147 m
   and SLF2 Davos 1563 m.
2. **Snow model**: SNOWPACK 3.7.0 runs each station in SLF's operational "virtual slopes" setup:
   the flat study plot plus four 38° slopes facing N, E, S and W, with wind-blown snow moved from
   the windward to the lee slope. New snow comes from measured snow depth (IMIS rain gauges are
   unheated and unusable in winter).
3. **Map**: swissALTI3D terrain at 10 m. Each cell takes the profile of the station nearest in
   elevation (plus 50 m per km of horizontal distance) and the virtual slope matching its aspect
   (cells under 10° use the flat field). Snow depth is interpolated between the two nearest
   stations.
4. **Model concern**: a score from 1.0 to 3.0 that rounds to low (under 1.5), moderate or high
   (2.5 and up), shown as a gradient on slopes of 25° and more. It is the highest of four
   indicators, each ramped through its moderate and high thresholds in `pipeline/lib/concern.ts`:
   layer instability from SLF's random forest model (Mayer et al. 2022) evaluated on every
   simulated layer within 10–150 cm of the surface (`pipeline/lib/instability.ts`), new snow,
   wind drift and wet snow.
5. **Forecast**: `npm run forecast` restarts each virtual slope from the end of the measured
   run and runs SNOWPACK about three days ahead on MeteoSwiss ICON-CH1 (1 km) and ICON-CH2 point
   forecasts from Open-Meteo. New snow then comes from forecast precipitation. The station data
   lags about a day, so the forecast also covers today. Forecast days are marked in the timeline
   and the panel.
6. **SLF bulletin**: the day's Davos bulletin (danger level, avalanche problems with aspects and
   elevations) is shown under the timeline and, for the picked elevation and aspect, in the
   profile panel, so the model can be read against the forecasters' assessment.

## Checking against the bulletin

`npm run validate` compares the model concern with SLF's danger level on every alpine virtual
slope and day, searches a grid of thresholds on one season and checks the result on the other.
Results are in [docs/validation.md](docs/validation.md). With the current thresholds, weighted
agreement (quadratic kappa) is about 0.5 on 2025-26 and 0.7 on the start of 2026-27, the
continuous score ranks slopes more like the bulletin than the level alone, and the model picks
up persistent weak layers and wet snow far more reliably than wind slabs.

## Running it

Requires Node 23+ (runs the TypeScript pipeline directly) and SNOWPACK at
`/Applications/Snowpack/bin/snowpack` (override with `SNOWPACK_BIN`).

```sh
npm install
npm run fetch:imis -- 2026-27     # download station data, write SMET input
npm run model -- 2026-27          # run SNOWPACK (about 10 s per season)
npm run forecast                  # run SNOWPACK ~3 days ahead on the MeteoSwiss forecast
npm run fetch:bulletins -- 2026-27  # SLF bulletins for the season (closed seasons are cached)
npm run fetch:terrain             # swissALTI3D + SWISSIMAGE (about 2 min, cached)
npm run build:data                # combine into web/public/data
npm run dev                       # open the viewer
```

The instability model's trees are in `pipeline/models/rf-instability.json`, converted from
SLF's published `RF_instability_model.sav` by `scripts/export-instability-model.py` (standard
library only; it reads the pickle without running anything in it).

`npm run pipeline` does the first six for the default (current) season. Seasons and the region
are set in `config/region.json`. `npm run build` type-checks everything and builds the viewer.

## Deploying

The site is static: the built viewer plus the generated data, about 25 MB, hosted on Vercel.
Vercel does not build it from git, because the data is produced by SNOWPACK and is not committed
(`git.deploymentEnabled` is off in `vercel.json`). GitHub Actions does it instead.

`.github/workflows/deploy.yml` runs on every push to `main`, at 07:30 and 16:30 UTC every day
(after SLF's station data and bulletins come out), and on demand from the Actions tab. It:

1. builds SNOWPACK 3.7.0 and MeteoIO 2.11.0 from SLF's source (`scripts/build-snowpack.sh`; cached
   after the first run),
2. restores the downloaded station files, bulletins and terrain from the Actions cache, so only
   new data is fetched (station files are extended with HTTP range requests),
3. runs every season through `scripts/ci-pipeline.sh`; if the forecast fails it deploys without
   forecast days,
4. deploys to Vercel production with `vercel build` and `vercel deploy --prebuilt --prod`.

It needs a `VERCEL_TOKEN` secret and `VERCEL_ORG_ID` / `VERCEL_PROJECT_ID` variables in the
repository's Actions settings. Pull requests get a type-check and build (`ci.yml`).

To deploy from this Mac instead: `npm run deploy`, or `npm run update` to refresh the data first.

If the data is more than 30 hours old during an open season, the viewer shows a warning instead of
passing old conditions off as current. The site asks search engines not to index it.

## Known limitations

- Five stations represent the whole area. Every N-facing slope at a similar elevation gets the
  same profile: no terrain shading, wind channelling or forest effects.
- Concern thresholds are tuned against SLF bulletins for one region and about one season, and
  have not been checked against field observations. The score's decimals show where a slope sits
  within a level; they are no more certain than the level.
- The instability model was trained on SLF's operational SNOWPACK setup and is applied to our
  runs unchanged; our new snow comes from measured snow depth and the model version differs.
- Wind slabs are found poorly. Station wind directions are channelled by the terrain around
  each station, so which slopes were loaded is a rough guess.
- Rain-on-snow is missed in the measured run (no usable winter precipitation input).
- Forecast days are a less constrained run: snow amounts depend on forecast precipitation and
  the snow-rain split, and there is no measured snow depth to correct them.
- The aerial photo is summer imagery.

## Data sources

- Weather stations: WSL Institute for Snow and Avalanche Research SLF, IMIS network
  ([doi:10.16904/envidat.406](https://doi.org/10.16904/envidat.406))
- Terrain and imagery: Federal Office of Topography swisstopo (swissALTI3D, SWISSIMAGE)
- Snow model: [SNOWPACK](https://snowpack.slf.ch), WSL Institute for Snow and Avalanche Research SLF
- Layer instability: random forest model by Mayer, van Herwijnen, Techel and Schweizer (2022),
  [doi:10.5194/tc-16-4593-2022](https://doi.org/10.5194/tc-16-4593-2022),
  [code and model](https://gitlabext.wsl.ch/mayers/random_forest_snow_instability_model) (MIT)
- Weather forecast: MeteoSwiss ICON-CH1 and ICON-CH2 via [Open-Meteo](https://open-meteo.com)
  (CC BY 4.0; the free API is for non-commercial use)
- Avalanche bulletins: WSL Institute for Snow and Avalanche Research SLF
  ([bulletin archive](https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/))

## Next

[docs/alpine3d-phase2.md](docs/alpine3d-phase2.md) scopes running Alpine3D over the whole
area instead of mapping 25 point simulations onto the terrain.
