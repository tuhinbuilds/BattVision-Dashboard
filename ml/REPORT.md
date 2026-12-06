# BattVision model evaluation

Model 2.0.0 (features v2), trained 2026-12-07 with scikit-learn 1.9.1.

[Severson et al. 2019, Nature Energy, A123 APR18650M1A LFP](https://doi.org/10.1038/s41560-019-0356-8)
[Authors’ data preparation](https://github.com/rdbraatz/data-driven-prediction-of-battery-cycle-life-before-capacity-degradation/blob/master/LoadData.m)

Raw records by batch {'2017-05-12': 46, '2017-06-30': 48, '2018-04-12': 46}. Used 124 physical cells and 99256 cycle rows (every valid cycle from the first). The train and held-out counts are 99 and 25; the held-out cells are the same 25 as model 1.1.0.

## Merged records

- 2017-06-30_c07 continued 2017-05-12_c00
- 2017-06-30_c08 continued 2017-05-12_c01
- 2017-06-30_c09 continued 2017-05-12_c02
- 2017-06-30_c15 continued 2017-05-12_c03
- 2017-06-30_c16 continued 2017-05-12_c04

## Exclusions

- 2018-04-12_c37: authors' channel 46 collection problem
- 2018-04-12_c23: authors' final capacity above 0.885 Ah
- 2018-04-12_c32: authors' final capacity above 0.885 Ah
- 2018-04-12_c02: authors' noisy channel
- 2018-04-12_c42: authors' noisy channel
- 2018-04-12_c43: authors' noisy channel
- 2017-05-12_c08: authors' unfinished batch-1 exclusion
- 2017-05-12_c10: authors' unfinished batch-1 exclusion
- 2017-05-12_c12: authors' unfinished batch-1 exclusion
- 2017-05-12_c13: authors' unfinished batch-1 exclusion
- 2017-05-12_c22: authors' unfinished batch-1 exclusion

## Features and targets

The DALY cycle counter identifies full cycles. INA226 voltage and current around a load step give a pack resistance proxy. T1 and T2 provide average and peak cell temperature. Capacity comes from integrating measured current over a full discharge; version 2 uses it only as the training target, never as a model input.

Features v2 are causal: each row uses only rows at or before it, and every row from the first valid observation gets features. Signals use a trailing nine-observation median. `ir_rel` divides resistance by the mean of the first min(n, 20) valid readings seen so far (the first row gives 1.0). `ir_slope` is the least-squares slope per cycle over the last min(n, 20) rows (0 on the first row). `window_len` (1 to 20) tells the models how much history they have.

- SoH inputs: cycle, ir_rel, ir_slope, tavg, tmax, window_len. No capacity is needed.
- RUL inputs: soh_est, soh_est_slope, ir_rel, ir_slope, tmax, cycle, window_len. `soh_est` is the SoH model's estimate and `soh_est_slope` its trailing slope. On training cells the estimates are out-of-fold (GroupKFold(5) by cell), so the RUL model learns from estimates that look like inference; measured capacity is not required.

The SoH target is smoothed capacity as a percentage of the fixed 1.1 Ah rating up to the first 80% crossing. The RUL target subtracts each cycle from the official MATLAB cycle_life descriptor, with continuation labels offset by the first segment length. Every cycle row enters training and evaluation (1.1.0 used every fifth cycle from cycle 20). All splits group by physical cell. Five grouped folds on training cells select the lowest mean MAE.

## Early-life predictions

Accuracy on the 25 held-out cells by stage of history. Stages are cycle numbers; at inference the stage comes from the number of observations. On the held-out cells the first valid row is cycle 1 to 2, and the two definitions differ on 22 of 21590 rows.

| Stage | SoH MAE (pp) | SoH RMSE (pp) | SoH R² | SoH rows | RUL MAE (cycles) | RUL rows | MAE ratio to 20+ | Confidence |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 1-4 | 0.57 | 0.75 | -0.011 | 90 | 272.2 | 90 | 1.12 | normal |
| 5-19 | 0.55 | 0.72 | 0.127 | 373 | 254.9 | 373 | 1.05 | normal |
| 20+ | 1.29 | 1.93 | 0.808 | 21127 | 242.2 | 21127 | 1.00 | normal |

Confidence tiers follow from these rows: a stage whose worse MAE ratio (SoH or RUL, against the 20+ stage) is at most 1.25 is `normal`, at most 2.0 is `medium`, otherwise `low`. predict.py returns the stage, the tier and that stage's measured MAE band; the stage comes from `window_len` (observations so far).

Read the early stages with care. Every lab cell starts near 100 % SoH, so an early SoH error is small in absolute terms even though the model explains little of it (see the SoH R² column). The early bands therefore hold for a pack observed from new; a pack whose first observation comes after unmonitored use is outside the training data, and its early estimate can be wrong by more than the band.

### Stage 20+ against model 1.1.0

Held-out rows at cycle 20 or later where model 1.1.0 has features (it needs 20 valid rows); both models scored on exactly these rows.

| Target | Rows | Cells | 1.1.0 MAE | 2.0.0 MAE | 1.1.0 RMSE | 2.0.0 RMSE | 1.1.0 R² | 2.0.0 R² |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| SOH | 21115 | 25 | 1.19 | 1.29 | 1.83 | 1.93 | 0.828 | 0.808 |
| RUL | 21115 | 25 | 155.18 | 242.16 | 292.20 | 364.90 | 0.496 | 0.213 |

1.1.0 RUL used measured capacity; 2.0.0 RUL uses the estimated SoH only. The 1.1.0 card's own held-out figures (every fifth cycle) were SoH MAE 1.18 pp and RUL MAE 155.5 cycles.

## Results over all held-out rows

### SOH (percentage points)

Selected Gradient Boosting by grouped CV MAE.
Training and held-out cell counts {'train': 99, 'test': 25}.

| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |
|---|---:|---:|---:|---:|---:|---:|
| Linear Regression | 1.807 | 2.285 | 0.729 | 1.834 ± 0.382 | 2.499 ± 0.767 | 0.623 ± 0.256 |
| Random Forest | 1.234 | 1.912 | 0.811 | 1.211 ± 0.166 | 1.784 ± 0.255 | 0.820 ± 0.052 |
| Gradient Boosting | 1.275 | 1.914 | 0.810 | 1.210 ± 0.140 | 1.702 ± 0.196 | 0.838 ± 0.036 |
| SVR | 1.346 | 2.013 | 0.790 | 1.268 ± 0.030 | 1.862 ± 0.113 | 0.807 ± 0.023 |

### RUL (cycles)

Selected Random Forest by grouped CV MAE.
Training and held-out cell counts {'train': 99, 'test': 25}.

| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |
|---|---:|---:|---:|---:|---:|---:|
| Linear Regression | 255.062 | 343.180 | 0.315 | 237.159 ± 18.834 | 331.478 ± 40.885 | 0.240 ± 0.079 |
| Random Forest | 242.590 | 364.966 | 0.225 | 192.954 ± 8.389 | 302.021 ± 14.398 | 0.355 ± 0.105 |
| Gradient Boosting | 234.655 | 320.848 | 0.401 | 196.697 ± 12.321 | 296.017 ± 28.516 | 0.391 ± 0.064 |
| SVR | 247.860 | 363.339 | 0.232 | 208.840 ± 13.726 | 325.554 ± 35.388 | 0.266 ± 0.063 |

#### RUL percentage errors on the held-out split

| Metric | Result | Evaluation rows |
|---|---:|---:|
| Cycle-life-normalized MAE | 34.27% | 21,590 across 25 cells |
| RUL MAPE with actual RUL ≥ 50 cycles | 63.22% | 20,357 |

Cycle-life-normalized MAE divides each cell’s RUL MAE by its official cycle life and averages the percentages equally across cells. RUL MAPE divides each eligible row’s absolute error by its actual remaining cycles and averages the percentages equally across rows. Both now include every cycle from the first.

Severson et al. reported 9.1% for predicting total cycle life from the first 100 cycles. BattVision evaluates remaining life at multiple ages using its own held-out split, so the paper’s figure serves as context only. [Severson et al. (2019)](https://doi.org/10.1038/s41560-019-0356-8)

Artifact bytes {'battvision_soh.joblib': 122992, 'battvision_rul.joblib': 8284035}. One warm laptop prediction over a full held-out history took 23.7 ms including feature construction.

## Limitations

Trained on 18650 LFP lab cells. Validate against measured ageing of the BattVision 32700 pack.
The study used controlled lab protocols, including resistance measurement at defined conditions. Pack load-step resistance includes wiring and can shift with state of charge and temperature. Relative resistance removes a constant scale factor. It still needs consistent measurements and validation on the pack. The held-out metrics describe unseen lab cells under the dataset protocols.
Every training cell is first observed at cycle 1, so the early stages pair a short history with a low cycle count. A pack whose first observation comes after earlier use (a counter already past 1) is outside what these stage figures measured; its predictions, and the tier attached to them, are not validated.

## Raspberry Pi inputs

The backend stores one cycle observation per equivalent full cycle of everyday use (discharge Ah / 18 Ah): the cycle number, the median load-step resistance of that window (pack voltage = sum of the four group voltages, steps of at least 1 A) and the BMS probe temperatures, in an SQLite table that survives raw telemetry retention. A result is returned from the first valid observation, with its stage and confidence tier. Measured capacities (manual capacity tests, or a full charge followed by a discharge to 3.0 V per group) calibrate the SoH per pack from two labels, and only when the correction beats the model in leave-one-label-out.
Physical pack inference and inference latency on the Raspberry Pi still require bench validation.

## Retrain

```bash
python3.11 -m venv ml/venv
ml/venv/bin/python -m pip install -r ml/requirements-lock.txt
# model 1.1.0 for the stage 20+ comparison: ml/models/* and ml/battvision_ml/features.py (as features_v1.py) at git 650ea51
ml/venv/bin/python ml/train.py --baseline <dir with the 1.1.0 files>
# with pack data exported from the Pi (System page, or GET /api/v1/ml/export):
ml/venv/bin/python ml/train.py --pack-data battvision-pack-data-<stamp>.json
```
