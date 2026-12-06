"""
Modular State of Charge (SoC) Estimation Service using Coulomb Counting.
- Integrates measured current over actual elapsed timestamps (dt).
- Explicitly tracks calibration state, current offset, and missing-data gaps.
- Does NOT assume pack voltage alone provides reliable LiFePO4 SoC.
- Reference capacity, full-charge voltage and charger taper current come from
  shared/hardware.json (18 Ah and 14.6 V for the 4S3P pack).
- Currents inside usage_tracking.current_dead_band_a (0.3 A) count as 0, so the DALY's
  -0.2 A reading at rest does not push the estimate upward while the pack is idle.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime
from typing import Optional, Union

from app.config import settings
from app.utils.clock import parse_iso_utc, to_utc

# The full-charge anchor accepts a reading this far below the configured full-charge voltage
# so that normal measurement error at the end of the CV phase does not block calibration.
FULL_CHARGE_VOLTAGE_TOLERANCE_V = 0.05


@dataclass
class SoCEstimateResult:
    soc_pct: Optional[float]
    remaining_capacity_ah: Optional[float]
    method: str
    calibrated: bool
    sign_convention: str
    status: str
    last_updated: Optional[str]
    note: str


@dataclass(frozen=True)
class SoCState:
    soc_pct: Optional[float]
    calibrated: bool
    last_ts: Optional[datetime]
    last_ts_iso: Optional[str]


@dataclass(frozen=True)
class SoCUpdate:
    """A computed but not yet committed SoC step (applied only after the DB insert succeeds)."""
    state: SoCState
    result: SoCEstimateResult


TimestampLike = Union[str, datetime]


def _as_utc(value: TimestampLike) -> datetime:
    return parse_iso_utc(value) if isinstance(value, str) else to_utc(value)


class CoulombCountingSoCService:
    def __init__(
        self,
        reference_capacity_ah: float = settings.battery.pack_nominal_capacity_ah,
        initial_soc_pct: Optional[float] = None,
        current_offset_a: float = 0.0,
        positive_is_discharge: bool = True,
        full_charge_voltage_v: float = settings.battery.pack_full_charge_voltage_v,
        taper_stop_current_a: float = settings.charger.taper_stop_current_a,
        current_dead_band_a: float = settings.usage.current_dead_band_a,
    ) -> None:
        self.current_dead_band_a = current_dead_band_a
        self.full_charge_voltage_v = full_charge_voltage_v
        self.taper_stop_current_a = taper_stop_current_a
        self.reference_capacity_ah = reference_capacity_ah
        self.current_offset_a = current_offset_a
        self.positive_is_discharge = positive_is_discharge
        self._state = SoCState(
            soc_pct=initial_soc_pct, calibrated=False, last_ts=None, last_ts_iso=None
        )

    def calibrate(self, known_soc_pct: float, timestamp_iso: Optional[str] = None) -> None:
        clamped = max(0.0, min(100.0, float(known_soc_pct)))
        ts = _as_utc(timestamp_iso) if timestamp_iso else self._state.last_ts
        self._state = SoCState(
            soc_pct=clamped,
            calibrated=True,
            last_ts=ts,
            last_ts_iso=ts.isoformat() if ts else None,
        )

    def reset(self) -> None:
        self._state = SoCState(soc_pct=None, calibrated=False, last_ts=None, last_ts_iso=None)

    def update(
        self,
        timestamp_iso: TimestampLike,
        pack_current_a: Optional[float],
        pack_voltage_v: Optional[float] = None,
        incoming_soc_hint: Optional[float] = None,
    ) -> SoCEstimateResult:
        """Computes and immediately applies one step (prepare + apply)."""
        step = self.prepare(timestamp_iso, pack_current_a, pack_voltage_v, incoming_soc_hint)
        self.apply(step)
        return step.result

    def apply(self, step: SoCUpdate) -> None:
        self._state = step.state

    def prepare(
        self,
        timestamp: TimestampLike,
        pack_current_a: Optional[float],
        pack_voltage_v: Optional[float] = None,
        incoming_soc_hint: Optional[float] = None,
    ) -> SoCUpdate:
        """Computes the next state without changing the service (pure with respect to self)."""
        ts = _as_utc(timestamp)
        ts_iso = ts.isoformat()
        st = self._state

        # If uninitialized and an explicit hint exists (e.g. demo packet), initialize as uncalibrated
        if st.soc_pct is None:
            if incoming_soc_hint is not None:
                new = SoCState(
                    soc_pct=max(0.0, min(100.0, float(incoming_soc_hint))),
                    calibrated=False,
                    last_ts=ts,
                    last_ts_iso=ts_iso,
                )
                return SoCUpdate(new, self._snapshot_of(new))
            return SoCUpdate(
                st,
                SoCEstimateResult(
                    soc_pct=None,
                    remaining_capacity_ah=None,
                    method="COULOMB_COUNTING",
                    calibrated=False,
                    sign_convention=self._sign_label(),
                    status="UNINITIALIZED",
                    last_updated=None,
                    note=(
                        f"SoC uninitialized. Calibrate at full charge ({self.full_charge_voltage_v:.1f} V) "
                        "or provide valid initial SoC."
                    ),
                ),
            )

        if pack_current_a is None:
            return SoCUpdate(
                st,
                SoCEstimateResult(
                    soc_pct=round(st.soc_pct, 2),
                    remaining_capacity_ah=round((st.soc_pct / 100.0) * self.reference_capacity_ah, 2),
                    method="COULOMB_COUNTING",
                    calibrated=st.calibrated,
                    sign_convention=self._sign_label(),
                    status="MISSING_CURRENT_HELD",
                    last_updated=st.last_ts_iso,
                    note="Current reading missing; previous SoC held without advancing integration.",
                ),
            )

        soc = st.soc_pct
        calibrated = st.calibrated
        if st.last_ts is not None:
            dt_sec = (ts - st.last_ts).total_seconds()
            if 0 < dt_sec <= 300:
                corrected_i = pack_current_a - self.current_offset_a
                if abs(corrected_i) < self.current_dead_band_a:
                    corrected_i = 0.0  # idle: sensor noise is not charge
                signed_discharge_a = corrected_i if self.positive_is_discharge else -corrected_i
                delta_ah = signed_discharge_a * (dt_sec / 3600.0)
                delta_soc = (delta_ah / self.reference_capacity_ah) * 100.0
                soc = max(0.0, min(100.0, soc - delta_soc))

                # Full-charge anchor: pack at the charger CV voltage with the current tapered
                # down to the configured stop current (reset to 100 %)
                if (
                    pack_voltage_v is not None
                    and pack_voltage_v >= self.full_charge_voltage_v - FULL_CHARGE_VOLTAGE_TOLERANCE_V
                    and abs(corrected_i) <= self.taper_stop_current_a
                ):
                    soc = 100.0
                    calibrated = True

        new = replace(st, soc_pct=soc, calibrated=calibrated, last_ts=ts, last_ts_iso=ts_iso)
        return SoCUpdate(new, self._snapshot_of(new))

    def _sign_label(self) -> str:
        return (
            "POSITIVE_DISCHARGE_NEGATIVE_CHARGE"
            if self.positive_is_discharge
            else "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
        )

    def snapshot(self) -> SoCEstimateResult:
        return self._snapshot_of(self._state)

    def _snapshot_of(self, st: SoCState) -> SoCEstimateResult:
        if st.soc_pct is None:
            return SoCEstimateResult(
                soc_pct=None,
                remaining_capacity_ah=None,
                method="COULOMB_COUNTING",
                calibrated=False,
                sign_convention=self._sign_label(),
                status="UNAVAILABLE",
                last_updated=None,
                note="Awaiting calibrated initial state and valid current telemetry.",
            )
        return SoCEstimateResult(
            soc_pct=round(st.soc_pct, 2),
            remaining_capacity_ah=round((st.soc_pct / 100.0) * self.reference_capacity_ah, 2),
            method="COULOMB_COUNTING",
            calibrated=st.calibrated,
            sign_convention=self._sign_label(),
            status="CALIBRATED_ESTIMATE" if st.calibrated else "UNCALIBRATED_ESTIMATE",
            last_updated=st.last_ts_iso,
            note=(
                "Estimated via elapsed-time Coulomb counting. "
                + (
                    "Full-charge calibration applied."
                    if st.calibrated
                    else "Uncalibrated estimate - not a validated lab measurement."
                )
            ),
        )
