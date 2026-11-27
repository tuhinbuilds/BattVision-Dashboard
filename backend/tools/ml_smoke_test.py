"""ML smoke test: load both models and run one prediction on a small synthetic history.

    cd backend && BV_MODELS_DIR=<models> BV_ML_DIR=<ml code> .venv/bin/python -m tools.ml_smoke_test

Used by deploy/setup_pi.sh after installing, by the Docker build, and by hand. Exits 1 and
prints the error when the runtime packages, the ML code (BV_ML_DIR) or the model files
(BV_MODELS_DIR) are missing or do not match. The synthetic history only proves the pipeline
runs; its numbers are not a result for any pack and are printed as such.
"""
from __future__ import annotations

import math
import sys


def main() -> int:
    from app.config import settings

    try:
        import numpy as np
        import pandas as pd

        from app.ml.runtime import predict_module

        predict = predict_module()
        models = predict.load_models(settings.models_dir, set_default=False)
        nominal = settings.battery.pack_nominal_capacity_ah
        cycle = np.arange(1, 26)
        history = pd.DataFrame({
            "cycle": cycle,
            "ir": 0.02 + cycle * 1e-4,
            "tavg": 25.0,
            "tmax": 27.0,
            "capacity": nominal - cycle * 0.01,
        })
        history.attrs["nominal_ah"] = nominal
        result = predict.predict(history, models=models)
        if result is None:
            raise RuntimeError("no prediction for a 25-cycle synthetic history")
        soh, rul = float(result["soh_pct"]), float(result["rul_cycles"])
        if not (math.isfinite(soh) and math.isfinite(rul)):
            raise RuntimeError(f"non-finite prediction (SoH {soh}, RUL {rul})")
    except Exception as exc:  # noqa: BLE001 - report every failure the same way
        print(f"ML smoke test FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        print(f"  BV_MODELS_DIR={settings.models_dir}  BV_ML_DIR={settings.ml_dir}", file=sys.stderr)
        return 1
    print(
        f"ML smoke test OK: model {result['model_version']} loaded from {settings.models_dir}; "
        f"synthetic 25-cycle history gives SoH {soh:.1f} %, RUL {rul:.0f} cycles "
        "(synthetic input, not a result for any pack)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
