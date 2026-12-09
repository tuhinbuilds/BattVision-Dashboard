"""
The one current-direction contract of BattVision (data convention version 2).

Canonical convention everywhere (packets after ingestion, SQLite, history, WebSocket, REST, rules,
ML features, capacity tests, exports, simulation, presentation mode):

    CANONICAL_CURRENT_CONVENTION = "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
    + A = charging (energy into the pack), - A = discharging (energy out of the pack)
    power_w = pack_voltage_v * canonical_current_a  (+ = energy in, - = energy out)

This is also the DALY's native convention: firmware bv-can-imu-1.2 decodes DALY CAN 0x90 as
(raw - 30000) * 0.1 A and sends it unchanged; the DALY's own state byte (0x93, sent as bms.state)
reads CHARGE with positive and DISCHARGE with negative current. So packets from that firmware
pass through unchanged.

How the input convention of a packet is decided (deterministic, in this order; never from the
sign of the current itself, never from a state that may have been derived from that sign):

  1. explicit packet metadata ``current_convention`` (newer firmware, the simulator, imports);
  2. the device contract for ``device_id`` in shared/hardware.json bms.current_sign.device_contracts
     (e.g. bv-esp32s3-can-01 = DALY native; the repo's design firmware BV-ESP32-01 = legacy
     positive-discharge, inverted exactly once);
  3. the source contract for ``source`` in bms.current_sign.source_contracts;
  4. otherwise AMBIGUOUS: the raw values are stored, but pack current, BMS current and power are
     stored as null, so nothing integrates a current whose direction is not known. Voltages,
     temperatures and vibration are kept.

The DALY's own state is only a consistency check: a canonical current outside the dead band that
contradicts it is flagged (``state_conflict``), never flipped.

Historical rows written before data convention 2 (schema <= 9) are converted by
tools/migrate_current_convention.py, not here and not at startup.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Tuple

from app.config import HardwareConfig, settings
from app.schemas.telemetry import TelemetryPacketV1

CANONICAL_CURRENT_CONVENTION = "POSITIVE_CHARGE_NEGATIVE_DISCHARGE"
LEGACY_POSITIVE_DISCHARGE_CONVENTION = "POSITIVE_DISCHARGE_NEGATIVE_CHARGE"
# The DALY's native convention is the canonical one.
DALY_NATIVE_CURRENT_CONVENTION = CANONICAL_CURRENT_CONVENTION
AMBIGUOUS_CURRENT_CONVENTION = "AMBIGUOUS"
KNOWN_CONVENTIONS = (CANONICAL_CURRENT_CONVENTION, LEGACY_POSITIVE_DISCHARGE_CONVENTION)

# Version of the stored current convention. 1 = schema <= 9 (stored + = discharge);
# 2 = schema 10 (stored + = charge, this module).
CURRENT_CONVENTION_VERSION = 2

BASIS_EXPLICIT = "EXPLICIT_PACKET"
BASIS_EXPLICIT_OVERRIDES_DEVICE = "EXPLICIT_OVERRIDES_DEVICE_CONTRACT"
BASIS_DEVICE = "DEVICE_CONTRACT"
BASIS_SOURCE = "SOURCE_CONTRACT"
BASIS_AMBIGUOUS = "NO_CONTRACT"


def _clean(value: Optional[float]) -> Optional[float]:
    if value is None:
        return None
    val = float(value)
    return 0.0 if val == 0.0 else val


def _negate(value: Optional[float]) -> Optional[float]:
    return None if value is None else _clean(-float(value))


# ------------------------------------------------------------------ direction helpers
def charge_component_a(current_a: Optional[float]) -> float:
    """Charging part of a canonical current (A, >= 0)."""
    return max(float(current_a), 0.0) if current_a is not None else 0.0


def discharge_component_a(current_a: Optional[float]) -> float:
    """Discharging part of a canonical current as a positive magnitude (A, >= 0)."""
    return max(-float(current_a), 0.0) if current_a is not None else 0.0


def is_charging(current_a: Optional[float], dead_band_a: float) -> bool:
    return current_a is not None and float(current_a) >= dead_band_a


def is_discharging(current_a: Optional[float], dead_band_a: float) -> bool:
    return current_a is not None and float(current_a) <= -dead_band_a


def split_trapezoid(i0: float, i1: float, dt_s: float) -> Tuple[float, float]:
    """(charge_ah, discharge_ah) moved between two canonical samples, current linear in between.

    Both values are positive magnitudes. A sign change between the samples is split at the zero
    crossing, so a charge -> discharge transition never nets one direction against the other.
    """
    if dt_s <= 0:
        return 0.0, 0.0
    i0, i1 = float(i0), float(i1)
    if i0 >= 0 and i1 >= 0:
        return (i0 + i1) / 2.0 * dt_s / 3600.0, 0.0
    if i0 <= 0 and i1 <= 0:
        return 0.0, -(i0 + i1) / 2.0 * dt_s / 3600.0
    t0 = dt_s * abs(i0) / (abs(i0) + abs(i1))  # time of the zero crossing
    first = i0 * t0 / 2.0 / 3600.0
    second = i1 * (dt_s - t0) / 2.0 / 3600.0
    chg = (first if first > 0 else 0.0) + (second if second > 0 else 0.0)
    dsg = (-first if first < 0 else 0.0) + (-second if second < 0 else 0.0)
    return chg, dsg


def split_energy_wh(p0: float, p1: float, dt_s: float) -> Tuple[float, float]:
    """(charge_wh, discharge_wh) between two signed power samples (W), split like the current."""
    return split_trapezoid(p0, p1, dt_s)


# ------------------------------------------------------------------ the contract
@dataclass(frozen=True)
class PolarityResolution:
    input_convention: str  # a KNOWN_CONVENTIONS value or AMBIGUOUS_CURRENT_CONVENTION
    inverted: bool
    basis: str

    @property
    def ambiguous(self) -> bool:
        return self.input_convention == AMBIGUOUS_CURRENT_CONVENTION


@dataclass(frozen=True)
class NormalizedCurrentResult:
    raw_pack_current: Optional[float]
    raw_power: Optional[float]
    raw_bms_current: Optional[float]
    pack_current: Optional[float]
    power: Optional[float]
    bms_current: Optional[float]
    input_convention: str
    inverted: bool
    basis: str
    state_conflict: bool

    @property
    def ambiguous(self) -> bool:
        return self.input_convention == AMBIGUOUS_CURRENT_CONVENTION


def _resolution_for(convention: str, basis: str) -> PolarityResolution:
    if convention == CANONICAL_CURRENT_CONVENTION:
        return PolarityResolution(CANONICAL_CURRENT_CONVENTION, False, basis)
    if convention == LEGACY_POSITIVE_DISCHARGE_CONVENTION:
        return PolarityResolution(LEGACY_POSITIVE_DISCHARGE_CONVENTION, True, basis)
    return PolarityResolution(AMBIGUOUS_CURRENT_CONVENTION, False, BASIS_AMBIGUOUS)


def resolve_record_polarity(
    *,
    source: str,
    device_id: Optional[str],
    explicit_convention: Optional[str] = None,
    hw_config: Optional[HardwareConfig] = None,
) -> PolarityResolution:
    """Input convention of one packet from its metadata and the configured contracts only."""
    hw = hw_config or settings.hardware
    device_conv = hw.device_current_contracts.get(device_id) if device_id is not None else None
    if explicit_convention is not None:
        if explicit_convention not in KNOWN_CONVENTIONS:
            return PolarityResolution(AMBIGUOUS_CURRENT_CONVENTION, False, BASIS_AMBIGUOUS)
        basis = BASIS_EXPLICIT if device_conv in (None, explicit_convention) else BASIS_EXPLICIT_OVERRIDES_DEVICE
        return _resolution_for(explicit_convention, basis)
    if device_conv is not None:
        return _resolution_for(device_conv, BASIS_DEVICE)
    source_conv = hw.source_current_contracts.get(source)
    if source_conv is not None:
        return _resolution_for(source_conv, BASIS_SOURCE)
    return PolarityResolution(AMBIGUOUS_CURRENT_CONVENTION, False, BASIS_AMBIGUOUS)


def state_conflicts(canonical_current: Optional[float], bms_state: Optional[str], dead_band_a: float) -> bool:
    """True when a canonical current outside the dead band contradicts the DALY's own state."""
    if canonical_current is None or bms_state not in ("CHARGE", "DISCHARGE"):
        return False
    if bms_state == "CHARGE":
        return float(canonical_current) <= -dead_band_a
    return float(canonical_current) >= dead_band_a


def normalize_values(
    resolution: PolarityResolution,
    *,
    pack_voltage: Optional[float],
    raw_pack_current: Optional[float],
    raw_power: Optional[float],
    raw_bms_current: Optional[float],
    bms_state: Optional[str] = None,
    state_dead_band_a: Optional[float] = None,
) -> NormalizedCurrentResult:
    """Canonical values from raw ones under a resolved contract (also used by the migration)."""
    raw_i, raw_p, raw_bi = _clean(raw_pack_current), _clean(raw_power), _clean(raw_bms_current)
    if resolution.ambiguous:
        norm_i = norm_p = norm_bi = None
    elif resolution.inverted:
        norm_i, norm_bi = _negate(raw_i), _negate(raw_bi)
        norm_p = _negate(raw_p)
    else:
        norm_i, norm_bi, norm_p = raw_i, raw_bi, raw_p
    if not resolution.ambiguous and pack_voltage is not None and norm_i is not None:
        norm_p = _clean(round(float(pack_voltage) * norm_i, 2))
    band = float(state_dead_band_a if state_dead_band_a is not None else settings.thresholds.alerts.state_dead_band_a)
    ref = norm_i if norm_i is not None else norm_bi
    return NormalizedCurrentResult(
        raw_pack_current=raw_i,
        raw_power=raw_p,
        raw_bms_current=raw_bi,
        pack_current=norm_i,
        power=norm_p,
        bms_current=norm_bi,
        input_convention=resolution.input_convention,
        inverted=resolution.inverted,
        basis=resolution.basis,
        state_conflict=state_conflicts(ref, bms_state, band),
    )


def normalize_packet_currents(
    packet: TelemetryPacketV1,
    *,
    hw_config: Optional[HardwareConfig] = None,
    state_dead_band_a: Optional[float] = None,
) -> NormalizedCurrentResult:
    """Canonical current / power of an incoming packet, keeping the raw values and provenance."""
    resolution = resolve_record_polarity(
        source=packet.source.value,
        device_id=packet.device_id,
        explicit_convention=packet.current_convention,
        hw_config=hw_config,
    )
    return normalize_values(
        resolution,
        pack_voltage=packet.pack_voltage,
        raw_pack_current=packet.pack_current,
        raw_power=packet.power,
        raw_bms_current=packet.bms.current if packet.bms is not None else None,
        bms_state=packet.bms.state if packet.bms is not None else None,
        state_dead_band_a=state_dead_band_a,
    )
