"""
Explore one Severson .mat batch file and export it to CSV so you can open it in Excel.

Run from the repo root, using the ML venv:
    ml/venv/bin/python ml/explore_mat.py ml/data/raw/2017-05-12_batchdata_updated_struct_errorcorrect.mat

What it does
  1. Prints how the file is organised (the keys inside it).
  2. Prints a short description of every cell: charging policy, cycle life, number of cycles.
  3. Saves:
       ml/data/explore/<batch>_cells.csv     one row per cell
       ml/data/explore/<batch>_summary.csv   one row per cycle per cell (capacity, IR, temps, ...)
       ml/data/explore/<batch>_cell0_cycle10.csv  raw time-series inside one cycle (V, I, T, Q vs time)
"""
import os
import sys

import h5py
import numpy as np
import pandas as pd

SUMMARY_KEYS = ["cycle", "QDischarge", "QCharge", "IR", "Tavg", "Tmin", "Tmax", "chargetime"]
CYCLE_KEYS = ["t", "V", "I", "T", "Qc", "Qd"]


def text(f, ref):
    """MATLAB strings are stored as 16-bit characters."""
    return f[ref][()].tobytes()[::2].decode()


def number(f, ref):
    return float(np.ravel(f[ref][()])[0])


def main(path):
    tag = os.path.basename(path)[:10]
    out_dir = os.path.join("ml", "data", "explore")
    os.makedirs(out_dir, exist_ok=True)

    with h5py.File(path, "r") as f:
        batch = f["batch"]
        print("Top-level keys:   ", list(f.keys()))
        print("Keys per cell:    ", list(batch.keys()))
        n_cells = batch["summary"].shape[0]
        print("Cells in this file:", n_cells)

        first_summary = f[batch["summary"][0, 0]]
        first_cycles = f[batch["cycles"][0, 0]]
        print("Summary columns:  ", list(first_summary.keys()))
        print("Per-cycle signals:", list(first_cycles.keys()))
        print()

        cells, summaries = [], []
        for i in range(n_cells):
            s = f[batch["summary"][i, 0]]
            df = pd.DataFrame({k: np.hstack(s[k][0, :].tolist()) for k in SUMMARY_KEYS})
            df.insert(0, "cell", f"{tag}_c{i:02d}")
            summaries.append(df)

            info = {
                "cell": f"{tag}_c{i:02d}",
                "policy": text(f, batch["policy_readable"][i, 0]),
                "cycle_life": number(f, batch["cycle_life"][i, 0]),
                "cycles_recorded": len(df),
                "first_capacity_Ah": round(float(df.QDischarge.iloc[1]), 4) if len(df) > 1 else None,
                "last_capacity_Ah": round(float(df.QDischarge.iloc[-1]), 4),
            }
            cells.append(info)
            print(f"{info['cell']}  policy={info['policy']:<22} cycle_life={info['cycle_life']:<7} "
                  f"cycles={info['cycles_recorded']:<5} capacity {info['first_capacity_Ah']} -> {info['last_capacity_Ah']} Ah")

        pd.DataFrame(cells).to_csv(os.path.join(out_dir, f"{tag}_cells.csv"), index=False)
        pd.concat(summaries).to_csv(os.path.join(out_dir, f"{tag}_summary.csv"), index=False)

        # Raw signals inside one cycle (cell 0, cycle 10): what happens second by second
        cyc = f[batch["cycles"][0, 0]]
        j = min(10, cyc["I"].shape[0] - 1)
        raw = pd.DataFrame({k: np.hstack(f[cyc[k][j, 0]][()]) for k in CYCLE_KEYS})
        raw.to_csv(os.path.join(out_dir, f"{tag}_cell0_cycle{j}.csv"), index=False)

    print()
    print("Saved CSVs in", out_dir)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
