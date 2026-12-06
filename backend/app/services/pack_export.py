"""
Export of every pack's cycle observations and capacity labels, for global retraining on a laptop
(ml/train.py --pack-data <file>). JSON keeps one block per pack; CSV is one long table with a
`record` column ("observation" or "label"). Both carry pack_id and the deployed model version.
Nothing is derived here: the rows are the stored observations and labels as they are.
"""
from __future__ import annotations

import csv
import io
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.database.models import CapacityLabelORM, PackCycleObservationORM
from app.services import pack_usage
from app.utils.clock import backend_clock, iso_from_ms

FORMAT = "battvision-pack-data"
FORMAT_VERSION = 1

CSV_COLUMNS = [
    "record", "pack_id", "model_version", "nominal_capacity_ah",
    # observation
    "window", "cycle", "efc", "bms_cycles", "cycles_while_unmonitored", "started_ms", "ended_ms", "ended_at",
    "ir_ohm", "ir_steps", "tavg_c", "tmax_c", "avg_dod_pct", "model_input", "skip_reason",
    # label
    "label_id", "label_kind", "at_ms", "at", "capacity_ah", "reference_capacity_ah", "soh_pct", "label_cycle",
    "label_efc", "test_id",
]


def _observation(o: PackCycleObservationORM) -> Dict[str, Any]:
    return {
        "window": o.window, "cycle": o.cycle, "efc": o.efc, "bms_cycles": o.bms_cycles,
        "cycles_while_unmonitored": bool(o.cycles_while_unmonitored), "started_ms": o.started_ms,
        "ended_ms": o.ended_ms, "ended_at": iso_from_ms(o.ended_ms), "ir_ohm": o.ir_ohm, "ir_steps": o.ir_steps,
        "tavg_c": o.tavg, "tmax_c": o.tmax, "avg_dod_pct": o.avg_dod_pct,
        "model_input": pack_usage.model_input(o), "skip_reason": pack_usage.skip_reason(o),
    }


def _label(lb: CapacityLabelORM) -> Dict[str, Any]:
    ref = lb.reference_capacity_ah
    return {
        "label_id": lb.id, "kind": lb.kind, "at_ms": lb.at_ms, "at": iso_from_ms(lb.at_ms),
        "capacity_ah": lb.capacity_ah, "reference_capacity_ah": ref,
        "soh_pct": round(lb.capacity_ah / ref * 100.0, 4) if ref else None,
        "cycle": lb.cycle, "efc": lb.efc, "test_id": lb.test_id,
    }


def export(db: Session, model_version: Optional[str]) -> Dict[str, Any]:
    pack_usage.update(db)
    ids = {r[0] for r in db.query(PackCycleObservationORM.pack_id).distinct()}
    ids |= {r[0] for r in db.query(CapacityLabelORM.pack_id).distinct()}
    packs: List[Dict[str, Any]] = []
    for pack_id in sorted(ids):
        obs = (db.query(PackCycleObservationORM).filter(PackCycleObservationORM.pack_id == pack_id)
               .order_by(PackCycleObservationORM.window).all())
        labels = (db.query(CapacityLabelORM).filter(CapacityLabelORM.pack_id == pack_id)
                  .order_by(CapacityLabelORM.at_ms, CapacityLabelORM.id).all())
        packs.append({
            "pack_id": pack_id,
            # One configured pack per Pi: its nominal capacity is the reference of every label.
            "nominal_capacity_ah": settings.battery.pack_nominal_capacity_ah,
            "observations": [_observation(o) for o in obs],
            "labels": [_label(lb) for lb in labels],
        })
    return {
        "format": FORMAT,
        "format_version": FORMAT_VERSION,
        "exported_at": backend_clock.now().isoformat(),
        "system_id": settings.system_id,
        "model_version": model_version,
        "packs": packs,
    }


def to_csv(doc: Dict[str, Any]) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=CSV_COLUMNS, lineterminator="\n")
    writer.writeheader()
    base = {"model_version": doc["model_version"]}
    for pack in doc["packs"]:
        common = {**base, "pack_id": pack["pack_id"], "nominal_capacity_ah": pack["nominal_capacity_ah"]}
        for o in pack["observations"]:
            writer.writerow({**common, "record": "observation", **o})
        for lb in pack["labels"]:
            writer.writerow({**common, "record": "label", "label_id": lb["label_id"], "label_kind": lb["kind"],
                             "at_ms": lb["at_ms"], "at": lb["at"], "capacity_ah": lb["capacity_ah"],
                             "reference_capacity_ah": lb["reference_capacity_ah"], "soh_pct": lb["soh_pct"],
                             "label_cycle": lb["cycle"], "label_efc": lb["efc"], "test_id": lb["test_id"]})
    return buf.getvalue()
