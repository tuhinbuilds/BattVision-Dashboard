"""Build per-cycle inputs from completed hardware capacity tests and matching telemetry."""
from statistics import median

from sqlalchemy import func, select

from app.config import settings
from app.database.models import CapacityTestRunORM, CycleMeasurementORM, TelemetryRecordORM
from app.schemas.telemetry import DataSourceType
from app.services.capacity_tests import FULL_START_SOC_PCT, STATUS_COMPLETED
from app.services.history import LOAD_STEP_MAX_GAP_S, detect_load_steps
from app.utils.clock import parse_time_param

HARDWARE_SOURCES = (DataSourceType.SERIAL_HARDWARE.value, DataSourceType.NETWORK_HARDWARE.value)


def completed_pack_tests(db):
    model = CapacityTestRunORM
    return list(db.scalars(select(model).where(
        model.status == STATUS_COMPLETED,
        model.pack_id == settings.battery.pack_id,
        model.data_source.in_(HARDWARE_SOURCES),
        model.start_soc_pct >= FULL_START_SOC_PCT,
        model.ah_integrated > 0,
    ).order_by(model.started_at, model.test_id)))


def cycle_history(db, runs):
    rows = []
    for run in runs:
        cycle = run.bms_cycles_at_start
        if cycle is None or not run.ended_at:
            continue
        if rows and cycle < rows[-1]["cycle"]:
            # A counter reset makes the early-life baseline ambiguous.
            return []
        if rows and cycle == rows[-1]["cycle"]:
            continue
        obs = db.get(CycleMeasurementORM, run.test_id) or measure_cycle(db, run)
        if obs is None:
            return []
        rows.append(dict(cycle=cycle, ir=obs.ir, tavg=obs.tavg, tmax=obs.tmax, capacity=run.ah_integrated))
    if runs and (not rows or rows[-1]["cycle"] != runs[-1].bms_cycles_at_start):
        return []
    return rows


def measure_cycle(db, run):
    if (run.data_source not in HARDWARE_SOURCES or not run.ended_at or run.bms_cycles_at_start is None
            or run.start_soc_pct is None or run.start_soc_pct < FULL_START_SOC_PCT):
        return None
    start = parse_time_param(run.started_at)
    end = parse_time_param(run.ended_at)
    before = start - int(1000 * LOAD_STEP_MAX_GAP_S)
    steps = [step for step in detect_load_steps(db, before, end, source_filter=run.data_source)["steps"]
             if step["t_ms"] >= start]
    telemetry = TelemetryRecordORM
    a1, a2, m1, m2 = db.execute(select(
        func.avg(telemetry.temp_01), func.avg(telemetry.temp_02),
        func.max(telemetry.temp_01), func.max(telemetry.temp_02),
    ).where(telemetry.ts_ms.between(start, end), telemetry.source == run.data_source,
            telemetry.temp_01.is_not(None), telemetry.temp_02.is_not(None))).one()
    if not steps or a1 is None or a2 is None:
        return None
    return CycleMeasurementORM(test_id=run.test_id, ir=median(step["r_ohm"] for step in steps),
                               tavg=(a1 + a2) / 2, tmax=max(m1, m2))
