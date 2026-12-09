"""
State of Charge (SoC) by coulomb counting, with a documented anchoring policy.

Anchoring policy (docs/deployment/POLARITY_V2_RUNBOOK.md, "SoC anchoring"):
- Seed: an uninitialised counter starts from the packet's own SoC, else the DALY SoC. A seeded
  estimate is UNCALIBRATED (anchor BMS_SEED). It is never pulled towards the DALY afterwards.
- Full charge: pack >= usage_tracking.label_full_pack_v with |I| < charger.taper_stop_current_a
  (app/telemetry/full_charge.py, the same rule as the automatic capacity labels) sets 100 %
  and CALIBRATED (anchor FULL_CHARGE).
- Integration: canonical current (+ = charge), strict dead band (|I| < 0.3 A counts 0 A, exactly
  0.3 A integrates), and only between two samples WITH current that are continuous: the same
  device and 0 < uptime step <= MAX_INTEGRATION_GAP_S (10 s), or, for packets without uptime,
  0 < wall-clock step <= 10 s. Nothing is integrated across a reboot, a gap or a missing-current
  stretch, and missing Ah is never inferred from SoC changes.
- Gaps: a gap up to SOC_HOLD_MAX_GAP_S (300 s) holds the value and adds the gap to
  unmonitored_s; a FULL_CHARGE anchor older than MAX_UNMONITORED_CALIBRATED_S (60 s) of
  unmonitored time is reported UNCALIBRATED. A longer gap, or one whose length is unknown
  (a reboot with the wall clock stepping back), invalidates the counter: it is re-seeded from
  the DALY SoC in the same packet (anchor BMS_SEED, after_gap noted), else it is UNAVAILABLE.
"""
from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import datetime
from typing import Optional, Union

from app.config import CURRENT_SIGN_CONVENTION, settings
from app.telemetry.full_charge import full_charge_reached
from app.utils.clock import parse_iso_utc, to_utc

MAX_INTEGRATION_GAP_S = 10.0          # same limit as pack usage, history and capacity tests
SOC_HOLD_MAX_GAP_S = 300.0            # longer gaps invalidate the counter
MAX_UNMONITORED_CALIBRATED_S = 60.0   # a full-charge anchor stays "calibrated" up to this much missed time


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
    anchor: Optional[str] = None             # FULL_CHARGE | BMS_SEED | None
    unmonitored_s: float = 0.0               # time without integrable current since the anchor
    reseeded_after_gap_s: Optional[float] = None


@dataclass(frozen=True)
class SoCState:
    soc_pct: Optional[float]
    calibrated: bool
    last_ts: Optional[datetime]
    last_ts_iso: Optional[str]
    anchor: Optional[str] = None
    unmonitored_s: float = 0.0
    last_device: Optional[str] = None
    last_uptime_ms: Optional[int] = None
    reseeded_after_gap_s: Optional[float] = None


@dataclass(frozen=True)
class SoCUpdate:
    """A computed but not yet committed SoC step (applied only after the DB insert succeeds)."""
    state: SoCState
    result: SoCEstimateResult
    event: Optional[str] = None  # SEED | RESEED_AFTER_GAP | INVALIDATED_AFTER_GAP | FULL_CHARGE_ANCHOR


TimestampLike = Union[str, datetime]


def _as_utc(value: TimestampLike) -> datetime:
    return parse_iso_utc(value) if isinstance(value, str) else to_utc(value)


class CoulombCountingSoCService:
    def __init__(
        self,
        reference_capacity_ah: float = settings.battery.pack_nominal_capacity_ah,
        initial_soc_pct: Optional[float] = None,
        current_offset_a: float = 0.0,
        full_charge_voltage_v: float = settings.usage.label_full_pack_v,
        taper_stop_current_a: float = settings.charger.taper_stop_current_a,
        current_dead_band_a: float = settings.usage.current_dead_band_a,
    ) -> None:
        self.current_dead_band_a = current_dead_band_a
        self.full_charge_voltage_v = full_charge_voltage_v
        self.taper_stop_current_a = taper_stop_current_a
        self.reference_capacity_ah = reference_capacity_ah
        self.current_offset_a = current_offset_a
        self._state = SoCState(
            soc_pct=initial_soc_pct, calibrated=False, last_ts=None, last_ts_iso=None,
            anchor=None if initial_soc_pct is None else "INITIAL",
        )

    def calibrate(self, known_soc_pct: float, timestamp_iso: Optional[str] = None) -> None:
        clamped = max(0.0, min(100.0, float(known_soc_pct)))
        ts = _as_utc(timestamp_iso) if timestamp_iso else self._state.last_ts
        self._state = SoCState(
            soc_pct=clamped, calibrated=True, last_ts=ts, last_ts_iso=ts.isoformat() if ts else None,
            anchor="MANUAL", unmonitored_s=0.0,
        )

    def reset(self) -> None:
        self._state = SoCState(soc_pct=None, calibrated=False, last_ts=None, last_ts_iso=None)

    def update(
        self,
        timestamp_iso: TimestampLike,
        pack_current_a: Optional[float],
        pack_voltage_v: Optional[float] = None,
        incoming_soc_hint: Optional[float] = None,
        dt_override_sec: Optional[float] = None,
        device_id: Optional[str] = None,
        uptime_ms: Optional[int] = None,
    ) -> SoCEstimateResult:
        """Computes and immediately applies one step (prepare + apply)."""
        step = self.prepare(timestamp_iso, pack_current_a, pack_voltage_v, incoming_soc_hint,
                            dt_override_sec=dt_override_sec, device_id=device_id, uptime_ms=uptime_ms)
        self.apply(step)
        return step.result

    def apply(self, step: SoCUpdate) -> None:
        self._state = step.state

    def _step_of(self, st: SoCState, ts: datetime, device_id: Optional[str],
                 uptime_ms: Optional[int], dt_override_sec: Optional[float]) -> tuple:
        """(dt_s to integrate, gap_s) from the last sample WITH current. gap_s None = unknown length."""
        if dt_override_sec is not None:  # explicit caller step (tests, replays): integrate or hold
            if 0 < dt_override_sec <= MAX_INTEGRATION_GAP_S:
                return dt_override_sec, 0.0
            return 0.0, (dt_override_sec if dt_override_sec > 0 else 0.0)
        wall = (ts - st.last_ts).total_seconds() if st.last_ts is not None else None
        same_device = device_id is not None and device_id == st.last_device
        if same_device and uptime_ms is not None and st.last_uptime_ms is not None:
            du = (uptime_ms - st.last_uptime_ms) / 1000.0
            if 0 < du <= MAX_INTEGRATION_GAP_S:
                return du, 0.0                      # continuous: hardware time, whatever the wall clock did
            if du > MAX_INTEGRATION_GAP_S:
                return 0.0, du                      # same boot, gap measured by the ESP32
            # reboot (uptime went back): the downtime is only known from the wall clock
            return 0.0, (wall if wall is not None and wall > 0 else None)
        if wall is None:
            return 0.0, 0.0
        if 0 < wall <= MAX_INTEGRATION_GAP_S:
            return wall, 0.0
        return 0.0, (wall if wall > 0 else None)

    def prepare(
        self,
        timestamp: TimestampLike,
        pack_current_a: Optional[float],
        pack_voltage_v: Optional[float] = None,
        incoming_soc_hint: Optional[float] = None,
        dt_override_sec: Optional[float] = None,
        device_id: Optional[str] = None,
        uptime_ms: Optional[int] = None,
    ) -> SoCUpdate:
        """Computes the next state without changing the service (pure with respect to self)."""
        ts = _as_utc(timestamp)
        ts_iso = ts.isoformat()
        st = self._state

        def seeded(after_gap_s: Optional[float]) -> SoCUpdate:
            new = SoCState(
                soc_pct=max(0.0, min(100.0, float(incoming_soc_hint))), calibrated=False,
                last_ts=ts if pack_current_a is not None else None,
                last_ts_iso=ts_iso if pack_current_a is not None else None,
                anchor="BMS_SEED", unmonitored_s=0.0,
                last_device=device_id if pack_current_a is not None else None,
                last_uptime_ms=uptime_ms if pack_current_a is not None else None,
                reseeded_after_gap_s=after_gap_s,
            )
            return SoCUpdate(new, self._snapshot_of(new), "SEED" if after_gap_s is None else "RESEED_AFTER_GAP")

        if st.soc_pct is None:
            if incoming_soc_hint is not None:
                return seeded(None)
            return SoCUpdate(st, self._unavailable(
                "UNINITIALIZED",
                f"SoC uninitialized. Calibrate at full charge ({self.full_charge_voltage_v:.1f} V) "
                "or provide valid initial SoC."))

        if pack_current_a is None:
            # Nothing integrated; the gap is measured from the last sample with current when current returns.
            return SoCUpdate(st, replace(self._snapshot_of(st), status="MISSING_CURRENT_HELD",
                                         note="Current reading missing; previous SoC held without advancing integration."))

        soc = st.soc_pct
        calibrated = st.calibrated
        anchor = st.anchor
        unmonitored = st.unmonitored_s
        reseeded = st.reseeded_after_gap_s
        raw_corrected_i = pack_current_a - self.current_offset_a
        if st.last_ts is not None or st.last_uptime_ms is not None:
            dt_sec, gap_s = self._step_of(st, ts, device_id, uptime_ms, dt_override_sec)
            if gap_s is None or gap_s > SOC_HOLD_MAX_GAP_S:
                # Too long (or unknown) without current: the old value is no longer an estimate.
                gap_txt = "an unknown time" if gap_s is None else f"{gap_s:.0f} s"
                if incoming_soc_hint is not None:
                    return seeded(gap_s if gap_s is not None else -1.0)
                invalid = SoCState(soc_pct=None, calibrated=False, last_ts=None, last_ts_iso=None)
                return SoCUpdate(invalid, self._unavailable(
                    "INVALIDATED_AFTER_GAP",
                    f"No current telemetry for {gap_txt}; the previous SoC is not carried across. "
                    "Waiting for a DALY SoC or a full charge."), "INVALIDATED_AFTER_GAP")
            unmonitored += gap_s
            if dt_sec > 0:
                # Strict < dead-band: |I| < 0.3 A is ignored for integration; exact +/-0.3 A integrates.
                integrated_i = 0.0 if abs(raw_corrected_i) < self.current_dead_band_a else raw_corrected_i
                # Canonical current (+ = charge): charging raises SoC, discharging lowers it.
                delta_soc = (integrated_i * dt_sec / 3600.0) / self.reference_capacity_ah * 100.0
                soc = max(0.0, min(100.0, soc + delta_soc))
        # Full-charge anchor on the raw (not dead-banded) current, the same rule as the capacity labels.
        event = None
        if full_charge_reached(pack_voltage_v, raw_corrected_i):
            event = None if (anchor == "FULL_CHARGE" and soc == 100.0) else "FULL_CHARGE_ANCHOR"
            soc, calibrated, anchor, unmonitored, reseeded = 100.0, True, "FULL_CHARGE", 0.0, None
        if calibrated and unmonitored > MAX_UNMONITORED_CALIBRATED_S:
            calibrated = False

        new = replace(st, soc_pct=soc, calibrated=calibrated, last_ts=ts, last_ts_iso=ts_iso,
                      anchor=anchor, unmonitored_s=unmonitored, last_device=device_id,
                      last_uptime_ms=uptime_ms, reseeded_after_gap_s=reseeded)
        return SoCUpdate(new, self._snapshot_of(new), event)

    def _unavailable(self, status: str, note: str) -> SoCEstimateResult:
        return SoCEstimateResult(soc_pct=None, remaining_capacity_ah=None, method="COULOMB_COUNTING",
                                 calibrated=False, sign_convention=self._sign_label(), status=status,
                                 last_updated=None, note=note)

    def _sign_label(self) -> str:
        # The service only ever sees canonical current (app/telemetry/polarity.py).
        return CURRENT_SIGN_CONVENTION

    def snapshot(self) -> SoCEstimateResult:
        return self._snapshot_of(self._state)

    def _snapshot_of(self, st: SoCState) -> SoCEstimateResult:
        if st.soc_pct is None:
            return self._unavailable("UNAVAILABLE", "Awaiting calibrated initial state and valid current telemetry.")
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
                + (f" Re-seeded from the DALY SoC after {st.reseeded_after_gap_s:.0f} s without current."
                   if st.reseeded_after_gap_s is not None and st.reseeded_after_gap_s >= 0 else "")
                + (f" {st.unmonitored_s:.0f} s without current since the anchor." if st.unmonitored_s > 0 else "")
            ),
            anchor=st.anchor,
            unmonitored_s=round(st.unmonitored_s, 1),
            reseeded_after_gap_s=st.reseeded_after_gap_s,
        )
