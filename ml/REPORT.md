# BattVision model evaluation

[Severson et al. 2019, Nature Energy, A123 APR18650M1A LFP](https://doi.org/10.1038/s41560-019-0356-8)
[Authors’ data preparation](https://github.com/rdbraatz/data-driven-prediction-of-battery-cycle-life-before-capacity-degradation/blob/master/LoadData.m)

Raw records by batch {'2017-05-12': 46, '2017-06-30': 48, '2018-04-12': 46}. Used 124 physical cells and 19398 cycle rows. The train and held-out counts are 99 and 25.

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

The DALY cycle counter identifies full cycles. INA226 voltage and current around a load step give a pack resistance proxy. Each resistance is divided by the mean of the pack’s first 20 smoothed valid readings. Its slope is measured per cycle over the last 20 valid rows. T1 and T2 provide average and peak cell temperature. Both models use these hardware signals as listed in the card. RUL also uses measured discharge capacity divided by rated capacity and the slope of that ratio. Capacity comes from integrating measured current over a full discharge.

Features use a trailing nine-observation median. The first prediction requires 20 valid observations. The target is smoothed capacity as a percentage of the fixed 1.1 Ah rating for SoH and cycles until the dataset-labelled end of life for RUL. The RUL label now subtracts each cycle from the official MATLAB cycle_life descriptor, with continuation labels offset by the first segment length. Every fifth cycle enters model comparison. All splits group by physical cell. Five grouped folds on training cells select the lowest mean MAE. Held-out cells are reserved for evaluation.

The forest is depth-limited from the outset. No post-training downsizing was required.

## Results

### SOH (percentage points)

Selected Random Forest by grouped CV MAE.
Training and held-out cell counts {'train': 99, 'test': 25}.

| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |
|---|---:|---:|---:|---:|---:|---:|
| Linear Regression | 1.8342070934325263 | 2.3059021302860816 | 0.7264361371754818 | 1.8712771404718644 ± 0.31891077662131834 | 2.536319359554769 ± 0.718000850231716 | 0.610341809270417 ± 0.26228127426809444 |
| Random Forest | 1.179111866866999 | 1.8191958330222862 | 0.8297308799600186 | 1.195742768008554 ± 0.11767089432911017 | 1.7475692569239043 ± 0.19828360178846924 | 0.8282001500019132 ± 0.04629552696592598 |
| Gradient Boosting | 1.296341038493835 | 1.9582284233448082 | 0.8027106298058246 | 1.2133235479863522 ± 0.11286343390844089 | 1.7014754937086374 ± 0.21129505175298488 | 0.8366132715636383 ± 0.04802927160782197 |
| SVR | 1.3505039849031875 | 2.0433373827395482 | 0.7851886881343919 | 1.3272118526450871 ± 0.14298692227737964 | 1.9666554417384 ± 0.2705682601455414 | 0.7802853112347566 ± 0.0626391952439325 |

### RUL (cycles)

Selected Random Forest by grouped CV MAE.
Training and held-out cell counts {'train': 99, 'test': 25}.

| Model | Holdout MAE | Holdout RMSE | Holdout R² | CV MAE | CV RMSE | CV R² |
|---|---:|---:|---:|---:|---:|---:|
| Linear Regression | 220.23970576821645 | 310.162955563576 | 0.43186765139041894 | 202.4745669313298 ± 13.019588599391676 | 292.1485383433913 ± 30.08531291155902 | 0.401628009212188 ± 0.03580625974696574 |
| Random Forest | 155.54313066502482 | 292.27833451230725 | 0.49549797581961774 | 104.41700103978033 ± 6.163375193402368 | 191.23477625210606 ± 13.269184625696937 | 0.7296776490983555 ± 0.08471636531029013 |
| Gradient Boosting | 155.79749867651162 | 265.5389933141849 | 0.5835850873053898 | 108.93057223125079 ± 7.01510826310919 | 187.35241292460123 ± 13.243614264883606 | 0.7520669563837228 ± 0.021942346311743875 |
| SVR | 182.80220423085515 | 302.14849029936056 | 0.4608488667311803 | 153.22768215842646 ± 13.346786241919382 | 271.79463418742574 ± 35.31800206365318 | 0.4841067656839826 ± 0.045733075769293086 |

#### RUL percentage errors on the held-out split

| Metric | Result | Evaluation rows |
|---|---:|---:|
| Cycle-life-normalized MAE | 15.327637% | 4,225 across 25 cells |
| RUL MAPE with actual RUL ≥ 50 cycles | 24.593445% | 3,978 |

Cycle-life-normalized MAE divides each cell’s RUL MAE by its official cycle life and averages the percentages equally across cells. RUL MAPE divides each eligible row’s absolute error by its actual remaining cycles and averages the percentages equally across rows.

Severson et al. reported 9.1% for predicting total cycle life from the first 100 cycles. BattVision evaluates remaining life at multiple ages using its own held-out split, so the paper’s figure serves as context only. [Severson et al. (2019)](https://doi.org/10.1038/s41560-019-0356-8)

Artifact bytes {'battvision_soh.joblib': 3638695, 'battvision_rul.joblib': 3608024}. One warm laptop prediction took 18.828707994543947 ms including feature construction.

## Limitations

Trained on 18650 LFP lab cells. Validate against measured ageing of the BattVision 32700 pack.
The study used controlled lab protocols, including resistance measurement at defined conditions. Pack load-step resistance includes wiring and can shift with state of charge and temperature. Relative resistance removes a constant scale factor. It still needs consistent measurements and validation on the pack. RUL depends on observed duty cycle and measured capacity history. The held-out metrics describe unseen lab cells under the dataset protocols.

## Raspberry Pi inputs

The backend pairs completed full-start capacity tests with DALY cycle counts, a load-step resistance proxy and both cell temperature probes. It stores eligible measurements in an internal SQLite table so the baseline survives raw telemetry retention. The live reference capacity comes from shared/hardware.json. Results require 20 distinct valid hardware observations.
Physical pack inference and inference latency on the Raspberry Pi still require bench validation.

## Retrain

```bash
python3.11 -m venv ml/venv
ml/venv/bin/python -m pip install -r ml/requirements-lock.txt
ml/venv/bin/python ml/train.py
```
