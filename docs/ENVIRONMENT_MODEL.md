# Environment model

**Status: experimental information.** Not a certified ISO 11079 calculation, not validated on riders, never a safe working time. Code: `web/lib/environment.js` (shared with the backend), weather in `web/lib/weather.js`.

## 1. Inputs and where they come from

| Input | Source | Kind |
|---|---|---|
| Air temperature, wind at 10 m, relative humidity, observation time | Open-Meteo for the chosen zone, or the labelled demonstration fixture | measured (or fixture) |
| Zone | chosen by the rider from 7 Delhi NCR zones; no GPS | self-reported |
| Clothing | preset (light 1.0, regular winter 1.8, heavy winter 2.6 clo) or a typed clo value (0.3–4.5) | self-reported, editable |
| Activity | preset metabolic rate (waiting 70, riding 95, walking with load 135, carrying/stairs 200 W/m²) | self-reported (estimated activity from motion is **not** used; it is not validated) |
| Exposure duration | minutes since the shift started | measured by the server clock |
| Relative air speed | only if explicitly given to the API (`air`), labelled `user_entered_relative_air_speed` | assumption |

Weather older than 90 minutes is **stale**. A failed refresh is shown as `stale_refresh_failed`. No weather is **unavailable**, and every estimate then says so instead of guessing.

## 2. Wind chill

`T_wc = 13.12 + 0.6215·T − 11.37·V^0.16 + 0.3965·T·V^0.16`, with T in °C and V in km/h at 10 m. This is the 2001 index used by Environment and Climate Change Canada and the US National Weather Service (Osczevski & Bluestein 2005).

* Defined only for **T ≤ 10 °C and V > 4.8 km/h**; otherwise Kanpan shows "not defined" with the reason. The air temperature is never relabelled as a wind chill.
* Checked against eight values from the ECCC table (rounded to whole °C), e.g. (0 °C, 20 km/h) → −5; (−10, 40) → −21; (−30, 60) → −50.
* Displayed separately from the air temperature, never instead of it.
* **Vehicle speed is not wind.** Riding at 30 km/h raises convective heat loss, but the index is defined for the 10 m meteorological wind on a person walking. Kanpan does not add riding speed to it.

## 3. IREQ and DLE

Structure from ISO/TR 11079:1993 (heat balance of a clothed person in the cold); coefficients as in Holmér's published IREQ program and its R port (`comf::calcIREQ`). Implemented independently.

* Heat balance: `M − W − E_res − C_res − E − R − C = S`, solved for the clothing insulation that closes it (bisection to |balance| < 0.01 W/m²).
* Two criteria: **minimal** (high strain: mean skin temperature `33.34 − 0.0354·M`, skin wetness 0.06) and **neutral** (`35.7 − 0.0285·M`, wetness `0.001·M`).
* Clothing area factor `f_cl = 1 + 1.197·I_cl` (I_cl in m²·°C/W); 1 clo = 0.155 m²·°C/W; boundary-layer insulation `I_a = 0.092·exp(−0.15·v − 0.22·w) − 0.0045`; walking speed `w = 0.0052·(M − 58)` capped at 1.2 m/s; air permeability index 8; mean radiant temperature = air temperature.
* **DLE**: with the worn insulation, find the heat storage rate S that balances the equation; DLE = 40 Wh/m² ÷ (−S). If S ≥ 0, the model predicts no net heat loss and DLE is unbounded.
* Validity: M 58–400 W/m², air −50 to +10 °C, air speed 0.4–18 m/s. Inputs outside are clamped and the clamp is reported. Above 10 °C the model is not run at all.
* **Exposure progress** = elapsed minutes ÷ DLE_min. At **60 %** (an experimental threshold from the original proposal) the rider sees "Consider warming up". The wording never says how long is safe.

### Reference values from this implementation (regular winter clothing, 1.8 clo worn; RH 80 %)

These are outputs of Kanpan's code, for regression and review. They are **not** reference values from the standard.

| Air °C | Air speed m/s | Activity | IREQ_min clo | IREQ_neutral clo | DLE_min h | Verdict |
|---|---|---|---|---|---|---|
| 10 | 1 | waiting (70) | 2.05 | 2.45 | 5.6 | insufficient |
| 10 | 1 | riding (95) | 1.31 | 1.68 | ∞ | neutral or warmer |
| 6 | 2 | waiting | 2.81 | 3.24 | 1.4 | insufficient |
| 6 | 2 | riding | 1.88 | 2.28 | 11.6 | insufficient |
| 6 | 5 | riding | 2.45 | 2.95 | 1.6 | insufficient |
| 2 | 3 | riding | 2.50 | 2.94 | 1.5 | insufficient |
| 0 | 5 | riding | 3.20 | 3.70 | 0.75 | insufficient |
| 0 | 5 | walking (135) | 2.01 | 2.49 | 3.1 | insufficient |
| −5 | 5 | riding | 3.82 | 4.33 | 0.53 | insufficient |

Tests (`tests/environment.test.js`) check that IREQ rises as air gets colder or windier and falls with activity, that DLE falls with less clothing, that the heat-balance residual is < 1 W/m², and that clamps are reported.

## 4. What is not established

* **No comparison with official reference outputs.** ISO 11079:2007 and its reference program were not available. Published ports of the 1993 model differ in details (for example how walking speed enters the insulation correction, and DLE iteration and display caps). We followed one consistent set and did not quantify the differences.
* **Rider physiology.** Riding metabolic rate (95 W/m²) is an assumption. A rider sits still in strong relative airflow, which the model's walking-speed term does not describe.
* **Clothing.** Preset clo values are typical ensemble figures, not measurements of what riders wear. Wet clothing, gloves and helmets are not modelled.
* **Microclimate.** Zone weather is not street-level weather.
* **Validation.** No human data. Any use beyond information needs a study under occupational-health supervision.

## 5. How it is presented

* Air temperature and wind chill shown separately, with source, observation time and staleness.
* "Demonstration weather · not a measurement" whenever the fixture is used.
* The IREQ figure is in a box labelled **Experimental estimate**, beside the clothing the rider chose. The text always adds "Your own sense of cold matters more" and "This is not a safe time limit".
* Assessment dimension `environment`: UNKNOWN / STALE / MONITORING / ENVIRONMENTAL_REMINDER. Missing or stale weather never produces a reassuring state.

## 6. Procurement question (from the original vision)

Could repeated "cold / very cold" reports under similar conditions show that a team needs better winter gear? The supervisor's weekly table groups shifts by ISO week × zone × clothing and shows self-reported feelings next to the median start temperature. Groups with fewer than three distinct riders are hidden. This can **prompt a conversation** about equipment. It cannot show that clothing was inadequate, and no single motion signal or report is used for that.
