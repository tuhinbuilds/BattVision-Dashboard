"""Loads the shared feature / prediction code from the ML folder.

There is one copy of that code, used by training and by the backend:

    <BV_ML_DIR>/predict.py
    <BV_ML_DIR>/battvision_ml/features.py

BV_ML_DIR defaults to <project root>/ml. That path is right for the repository, for the
Raspberry Pi bundle (/opt/battvision/ml) and for the Docker image (/app/ml). The folder is
imported as a private package under its own name, so nothing is added to sys.path.
"""
from __future__ import annotations

import importlib
import importlib.machinery
import importlib.util
import sys
from pathlib import Path
from types import ModuleType

from app.config import settings

_PACKAGE = "battvision_ml_runtime"
REQUIRED_FILES = ("predict.py", "battvision_ml/features.py")


class MLRuntimeError(RuntimeError):
    """The ML code folder is missing or incomplete."""


def ml_dir() -> Path:
    return Path(settings.ml_dir)


def _package() -> str:
    root = ml_dir().resolve()
    missing = [name for name in REQUIRED_FILES if not (root / name).is_file()]
    if missing:
        raise MLRuntimeError(
            f"ML code not found in {root} (set BV_ML_DIR): missing {', '.join(missing)}."
        )
    loaded = sys.modules.get(_PACKAGE)
    if loaded is not None and list(getattr(loaded, "__path__", [])) == [str(root)]:
        return _PACKAGE
    # A different folder than before (tests): drop the old package and its submodules.
    for name in [m for m in sys.modules if m == _PACKAGE or m.startswith(_PACKAGE + ".")]:
        del sys.modules[name]
    spec = importlib.machinery.ModuleSpec(_PACKAGE, None, is_package=True)
    spec.submodule_search_locations = [str(root)]
    sys.modules[_PACKAGE] = importlib.util.module_from_spec(spec)
    return _PACKAGE


def predict_module() -> ModuleType:
    """ml/predict.py (load_models, predict, predict_features)."""
    return importlib.import_module(f"{_package()}.predict")


def features_module() -> ModuleType:
    """ml/battvision_ml/features.py (features, SOH, RUL)."""
    return importlib.import_module(f"{_package()}.battvision_ml.features")
