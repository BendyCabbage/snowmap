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
4. **Model concern**: SNOWPACK's own stability class (from SSI and Sk38), its weakest layer and
   critical cut length, new snow, wind loading and wet snow, summarised by
   `pipeline/lib/concern.ts`. Shown only on slopes of 25° and more.

## Running it

Requires Node 23+ (runs the TypeScript pipeline directly) and SNOWPACK at
`/Applications/Snowpack/bin/snowpack` (override with `SNOWPACK_BIN`).

```sh
npm install
npm run fetch:imis -- 2026-27     # download station data, write SMET input
npm run model -- 2026-27          # run SNOWPACK (about 10 s per season)
npm run fetch:terrain             # swissALTI3D + SWISSIMAGE (about 2 min, cached)
npm run build:data                # combine into web/public/data
npm run dev                       # open the viewer
```

`npm run pipeline` does the first four for the default (current) season. Seasons and the region
are set in `config/region.json`. `npm run build` type-checks everything and builds the viewer.

## Known limitations

- Five stations represent the whole area. Every N-facing slope at a similar elevation gets the
  same profile: no terrain shading, wind channelling or forest effects.
- Concern thresholds are first guesses and have not been checked against SLF bulletins or field
  observations. SNOWPACK's stability classes tend to be conservative.
- Rain-on-snow is missed (no usable winter precipitation input).
- The aerial photo is summer imagery.

## Data sources

- Weather stations: WSL Institute for Snow and Avalanche Research SLF, IMIS network
  ([doi:10.16904/envidat.406](https://doi.org/10.16904/envidat.406))
- Terrain and imagery: Federal Office of Topography swisstopo (swissALTI3D, SWISSIMAGE)
- Snow model: [SNOWPACK](https://snowpack.slf.ch), WSL Institute for Snow and Avalanche Research SLF
