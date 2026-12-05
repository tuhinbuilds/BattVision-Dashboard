/** Per-rule facts for the Alerts page: source category, the limits behind it, what to check. */
import { measurementSources, type HardwareConfig, type ThresholdLevels } from '../config/hardware';

export type AlertCategory = 'cells' | 'current' | 'temperature' | 'bms' | 'health' | 'links' | 'sensors';

export const CATEGORY_LABEL: Record<AlertCategory, string> = {
  cells: 'Cells & pack',
  current: 'Current',
  temperature: 'Temperature',
  bms: 'BMS',
  health: 'Health',
  links: 'Links',
  sensors: 'Sensors',
};

export function categoryOf(ruleId: string): AlertCategory {
  if (ruleId.startsWith('CELL_') || ruleId.startsWith('PACK_')) return 'cells';
  if (ruleId.endsWith('_OVER_CURRENT') || ruleId === 'SMALL_CURRENT') return 'current';
  if (ruleId.startsWith('TEMP_')) return 'temperature';
  if (ruleId === 'BMS_SOC' || ruleId === 'BMS_PROTECTION' || ruleId === 'BMS_MOSFET') return 'bms';
  if (ruleId === 'SOH_LEVEL' || ruleId === 'IR_RISE') return 'health';
  if (ruleId.endsWith('_LINK')) return 'links';
  return 'sensors';
}

export interface RuleLimits {
  limit: ThresholdLevels;
  /** Display unit ("°C", not the file's "C"). */
  unit: string;
  decimals: number;
}

const UNIT_LABEL: Record<string, string> = { C: '°C', 'C/min': '°C/min', x: '×' };
const VALUE_DECIMALS: Record<string, number> = { V: 3, mV: 0, A: 2, C: 1, 'C/min': 2, '%': 0, s: 1, x: 1 };

/**
 * The threshold behind an alert, by the hardware.json key the rule used (it depends on the
 * pack state, e.g. cell_over_voltage_charging_v while charging). null for rules without one.
 */
export function limitsFor(limitKey: string | null | undefined, hw: HardwareConfig): RuleLimits | null {
  if (!limitKey) return null;
  const limit = Object.values(hw.thresholds).find((l) => l.key === limitKey);
  if (!limit) return null;
  return { limit, unit: UNIT_LABEL[limit.unit] ?? limit.unit, decimals: VALUE_DECIMALS[limit.unit] ?? 2 };
}

/** "3.65 V · As configured in the DALY app, verify" for an alert card, "" when the BMS has no setting. */
export function bmsTripText(bmsTripLabel: string | null | undefined, hw: HardwareConfig): string {
  if (!bmsTripLabel) return '';
  const p = hw.bmsProtection;
  return p.verified ? `BMS configured to trip at ${bmsTripLabel}` : `BMS configured to trip at ${bmsTripLabel} · ${p.source}`;
}

/** What an operator should look at first. Monitoring only: the DALY BMS protects the pack. */
export function adviceFor(ruleId: string, hw: HardwareConfig): string {
  // The advice names the sensors of this build (shared/hardware.json), not of the design.
  const sources = measurementSources(hw);
  const signNote = hw.bms.currentSign.verified ? '' : ' The current direction is not yet verified on this pack.';
  const nb = ' ';
  const [lo, hi] = hw.alerts.smallCurrentBandA;
  switch (ruleId) {
    case 'CELL_OVER_VOLTAGE':
      return `While charging and for ${hw.alerts.postChargeSettleS / 60}${nb}min after, a cell at the top of charge (info) is normal: the DALY balances there and ends the charge at its own limit. A warning while charging means the DALY is slow to cut off; a critical means it did not: stop the charger and check the DALY's cell over-voltage setting and its charge MOSFET. At rest or under load a high cell means the charge went too far or a group is weak.`;
    case 'CELL_UNDER_VOLTAGE':
      return sources.groups === 'ADS1115'
        ? 'Switch the load off and recharge. Compare the tap and DALY readings for that group, and check the DALY under-voltage trip setting.'
        : 'Disconnect the load and recharge. Check the DALY under-voltage trip setting.';
    case 'PACK_OVER_VOLTAGE':
      return `While charging the pack sits at the charger's ${hw.charger.voltageV}${nb}V CV at the end of charge (info). Above it the charger is not holding its setting: stop charging and check the charger. At rest, a high pack voltage means the charge went too far.`;
    case 'PACK_UNDER_VOLTAGE':
      return 'Switch the load off and recharge. Look for the lowest cell group in the cell rules.';
    case 'CELL_IMBALANCE':
      return sources.groups === 'ADS1115'
        ? 'Compare the ADS1115 tap and the DALY reading of the low group; check its tap wire and busbar screws. Let the DALY balance at the top of charge. The resting imbalance is judged once the cells have settled after a charge; the resting trend per cycle is on the Health page.'
        : 'Check the balance lead and the busbar strip of the low group. Let the DALY balance at the top of charge. The resting imbalance is judged once the cells have settled after a charge; the resting trend per cycle is on the Health page.';
    case 'DISCHARGE_OVER_CURRENT':
      return sources.pack === 'INA226'
        ? `The load bank draws about ${hw.loadBank.nominalCurrentA}${nb}A. Check for an extra load or a short, and that the INA226 shunt value matches the firmware.`
        : `Check for a load larger than expected or a short. The current is the DALY's own reading.${signNote}`;
    case 'CHARGE_OVER_CURRENT':
      return sources.pack === 'INA226'
        ? `The charger gives ${hw.charger.currentA}${nb}A. Check the charger, and the INA226 shunt value and current sign.`
        : `The charger gives ${hw.charger.currentA}${nb}A. Check the charger. The current is the DALY's own reading.${signNote}`;
    case 'SMALL_CURRENT':
      return `Small load or sensor offset? ${lo}–${hi}${nb}A has flowed steadily for ${hw.alerts.smallCurrentHoldS / 60}${nb}min: look for a forgotten load, or a current offset in the reading.${signNote}`;
    case 'TEMP_SPREAD':
      return 'One BMS probe reads much warmer than the others: check the airflow, a loose busbar (local heating) and that the load is spread evenly. Probe locations are not mapped.';
    case 'TEMP_RISE':
      return 'The hottest probe is climbing fast: reduce the load or the charge current and check the airflow. A fast rise at a modest current can mean a poor connection.';
    case 'BMS_SOC':
      return "Below the warning, recharge soon. At 100 % (info) the charge is complete. The SOC is the DALY's own estimate.";
    case 'SOH_LEVEL':
      return 'Capacity has faded. Confirm with a capacity test and compare with the labels on the Health page. This rule uses only a measured SoH or a model estimate with enough confidence.';
    case 'IR_RISE':
      return 'Internal resistance grows with age and with loose connections: check the busbar screws first, then compare with the next load step.';
    case 'BMS_PROTECTION':
      return 'A cell over-voltage flag at the end of a charge (info) is the DALY ending the charge normally. Any other flag means the DALY has acted on its own limits: find the cause before you reset it, and compare the value named in the flag with the protection settings in the DALY app.';
    case 'BMS_MOSFET':
      return 'The DALY switched a MOSFET off. Charge off at the end of a charge (info) is normal. Otherwise, if no reason is reported, read its alarms in the DALY app. Nothing charges or discharges through an open MOSFET.';
    case 'PI_LINK':
      return 'Check the USB cable between the ESP32 and the Pi and that the backend bridge is running. The ESP32 buffers frames meanwhile.';
    case 'BMS_LINK':
      return `Check the DALY ${hw.sensors.find((sn) => sn.id === 'DALY')?.bus ?? 'UART'} wiring to the ESP32 and that the BMS is awake. Its own protection keeps working without the link.`;
    case 'VIBRATION':
      return `Check the pack mounting and anything vibrating near it. The baseline is the median resting RMS over the last ${hw.alerts.vibrationBaselineWindowH}${nb}h.`;
    case 'SENSOR_FAULT':
      return 'Check the wiring and bus address of the sensor named above. Rules that need it are not evaluated meanwhile.';
    default: {
      if (ruleId === 'TEMP_PACK') return 'Pause the load or the charger until the pack is back in range, and check the airflow around it. While charging the limits are tighter, and cold also counts. The probe named is one of the DALY probes; where it sits in the pack is not mapped.';
      const probe = hw.probes.find((p) => `TEMP_${p.id}` === ruleId);
      if (probe?.role === 'LOAD_HEATSINK') return 'Check the load-bank fins are clear and have air around them. A capacity test stops by itself above the critical level.';
      if (probe?.role === 'AMBIENT') return 'The bench is warm: improve airflow around the pack before charging or discharging.';
      return 'Pause the load or the charger until the cells cool; check the probe sits on the cell and airflow around the pack.';
    }
  }
}
