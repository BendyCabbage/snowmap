# Phase 2: Alpine3D

Scoping notes, December 2026. Nothing here is built yet.

## Why

Phase 1 gives every cell the profile of one of 25 point simulations (5 stations × flat + 4
slopes at 38°). Two N-facing slopes at 2400 m get the same snowpack whether one sits in a
shaded gully and the other on an open ridge, and slope angle, real aspect and terrain shading
are ignored. Alpine3D runs SNOWPACK in every grid cell with meteorology interpolated across the
terrain and radiation computed for each cell's slope, aspect and horizon. That is the
"every part of the mountain" view the project is after.

## What the installed Alpine3D can do

Alpine3D 3.2.0 from the SLF DMG (`/Applications/Alpine3d`, x86_64, runs under Rosetta; it
links its own SNOWPACK 3.6.0 library).

| Need | Alpine3D 3.2.0 |
|---|---|
| Snow depth, SWE, surface temperature per cell | Yes, gridded outputs (`GRIDS_PARAMETERS`: HS, SWE, TSS, ...) at any interval |
| Full layering and stability per cell | Not as grids. Full `.pro`/`.met` only at points of interest (POIs); per-cell `.sno` state dumps for restarts |
| Terrain shading and radiation | Yes (`--enable-eb`, terrain radiation) |
| Wind drift | Only with precomputed 3D wind fields (ARPS-type GRID3D, `--enable-drift`); none available here |
| Precipitation | Needs PSUM input; it cannot be driven by measured snow depth like the station runs |
| Parallel runs | `run.sh` supports OpenMP and MPI, but this binary does not link an OpenMP runtime, so it runs single-threaded |

## Measured cost

The bundled Stillberg example (17 × 17 cells at 100 m, 10 stations, energy balance on) ran two
weeks of October 2014 in 25 s on this Mac: about **6 ms per cell per simulated day**,
single-threaded under Rosetta, with little snow on the ground. Deep winter snowpacks have many
more layers; assume 3× that.

For the 8 × 8 km Davos–Parsenn box:

| Grid | Cells | One season, 1 thread | One day's update, 1 thread |
|---|---:|---:|---:|
| 100 m | 6,400 | ~9 h | ~2 min |
| 50 m | 25,600 | ~36 h | ~8 min |
| 25 m | 102,400 | ~6 days | ~30 min |
| 10 m | 640,000 | weeks | ~3 h |

These figures are rough. A native arm64 build with OpenMP should cut them by roughly the core
count (and the Rosetta overhead), which would make 50 m seasons an overnight job and a daily
25 m update a few minutes.

## Forcing: reuse the Phase 1 station runs

The IMIS stations do not measure usable winter precipitation or incoming radiation, which is
why Phase 1 drives SNOWPACK from snow depth. Those station runs already estimate what Alpine3D
needs. From each flat-field `.met`:

- **PSUM**: `Precipitation rate at surface (solid only)`, the snowfall SNOWPACK infers from the
  measured snow depth. 2025-26 totals look plausible: WFJ2 600 mm, PAR2 910 mm, SLF2 270 mm.
  Rain is still missed.
- **ISWR, ILWR**: SNOWPACK's incoming shortwave (from measured reflected shortwave and modelled
  albedo) and incoming longwave.
- **TA, RH, VW, DW**: measured.

So the pipeline becomes: IMIS → SNOWPACK station runs (as now) → write "virtual station" SMET
files with those columns → Alpine3D. Forecast days work the same way from the ICON-CH1 forecast
run, which already has PSUM and ISWR.

## Getting layers and stability on click

Alpine3D has no stability grids, so use points of interest chosen by terrain class:

1. Classify every cell by elevation band (100 m), aspect (8 sectors) and slope class (<30°,
   30–35°, 35–40°, >40°), keeping only classes that occur.
2. Put one POI at a representative cell of each class: about 15 bands × 8 × 4, so up to 480
   POIs and probably 250–350 in practice. Alpine3D writes full `.pro`/`.met` at each POI.
3. A clicked cell shows its class's POI profile, and the concern map uses the POIs (the same
   `assessConcern` as now).
4. Snow depth, new snow and SWE come from the per-cell grids, so those layers become truly
   spatial.

That is 10–15 times as many profiles as Phase 1, each simulated on real terrain instead of a
generic 38° slope, while the day files stay small.

## Steps

1. **Build Alpine3D from source for arm64 with OpenMP** (CMake; MeteoIO, SNOWPACK, Alpine3D from
   code.wsl.ch, plus Homebrew `libomp`). This is the riskiest step. If it fails, use the DMG
   build at 100 m for the proof of concept.
2. **Land cover grid**: swissTLM3D land cover (open data) → PREVAH codes: forest, alpine meadow,
   rock, water, settlement. Forest matters below about 2100 m at Davos.
3. **Forcing writer**: `pipeline/a3d-forcing.ts` builds virtual station SMETs from the station
   runs.
4. **POI selection and run script**: `pipeline/run-alpine3d.ts` writes the DEM/land cover as
   ARC grids, the POI file and `io.ini`, then runs with `--enable-eb`.
5. **Web data**: per-day HS/HN/SWE grids as `Uint16` planes, and POI profiles in the existing
   `ProfileOut` format. The viewer mostly just needs a different cell → profile lookup.
6. **Check it**: compare Alpine3D at the station cells with the station runs and measured snow
   depth, then re-run `npm run validate`.

## Open questions

- Does a native OpenMP build run 25 m in acceptable time? That decides the resolution.
- Wind drift. Without 3D wind fields Alpine3D does not move snow between cells, so wind slab
  detection stays with the station drift index from Phase 1. WindNinja gives 2D surface winds,
  not the 3D fields Alpine3D reads; bridging that is a separate project.
- Precipitation lapse rate and the IDW interpolation across five stations need checking
  against the station snow depths, especially for SLF2 in the valley.
