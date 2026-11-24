/** Per-rule facts for the Alerts page: source category, threshold pair, what to check. */
import type { HardwareConfig, ThresholdPair } from '../config/hardware';

export type AlertCategory = 'cells' | 'current' | 'temperature' | 'links' | 'sensors';

export const CATEGORY_LABEL: Record<AlertCategory, string> = {
  cells: 'Cells',
  current: 'Current',
  temperature: 'Temperature',
  links: 'Links',
  sensors: 'Sensors',
};

export function categoryOf(ruleId: string): AlertCategory {
  if (ruleId.startsWith('CELL_')) return 'cells';
  if (ruleId.endsWith('_OVER_CURRENT')) return 'current';
  if (ruleId.startsWith('TEMP_')) return 'temperature';
  if (ruleId.endsWith('_LINK')) return 'links';
  return 'sensors';
}

export interface RuleLimits {
  pair: ThresholdPair;
  unit: string;
  decimals: number;
}

/** The threshold pair behind a rule, for the value-against-limit bar (null for link / sensor rules). */
export function limitsFor(ruleId: string, hw: HardwareConfig): RuleLimits | null {
  const t = hw.thresholds;
  switch (ruleId) {
    case 'CELL_OVER_VOLTAGE':
      return { pair: t.cellOverVoltageV, unit: 'V', decimals: 3 };
    case 'CELL_UNDER_VOLTAGE':
      return { pair: t.cellUnderVoltageV, unit: 'V', decimals: 3 };
    case 'CELL_IMBALANCE':
      return { pair: t.cellImbalanceMv, unit: 'mV', decimals: 0 };
    case 'DISCHARGE_OVER_CURRENT':
      return { pair: t.dischargeOverCurrentA, unit: 'A', decimals: 2 };
    case 'CHARGE_OVER_CURRENT':
      return { pair: t.chargeOverCurrentA, unit: 'A', decimals: 2 };
    default: {
      const probe = ruleId.startsWith('TEMP_') ? hw.probes.find((p) => `TEMP_${p.id}` === ruleId) : null;
      return probe ? { pair: t[probe.threshold], unit: '°C', decimals: 1 } : null;
    }
  }
}

/** What an operator should look at first. Monitoring only: the DALY BMS protects the pack. */
export function adviceFor(ruleId: string, hw: HardwareConfig): string {
  switch (ruleId) {
    case 'CELL_OVER_VOLTAGE':
      return `Check the charger ends at ${hw.charger.voltageV}\u00a0V (CV) and that the DALY is balancing. Above the critical level stop charging; the DALY trips at its own limit.`;
    case 'CELL_UNDER_VOLTAGE':
      return 'Switch the load off and recharge. Compare the tap and DALY readings for that group, and check the DALY under-voltage trip setting.';
    case 'CELL_IMBALANCE':
      return 'Compare the ADS1115 tap and the DALY reading of the low group; check its tap wire and busbar screws. Let the DALY balance at the top of charge.';
    case 'DISCHARGE_OVER_CURRENT':
      return `The load bank draws about ${hw.loadBank.nominalCurrentA}\u00a0A. Check for an extra load or a short, and that the INA226 shunt value matches the firmware.`;
    case 'CHARGE_OVER_CURRENT':
      return `The charger gives ${hw.charger.currentA}\u00a0A. Check the charger, and the INA226 shunt value and current sign.`;
    case 'PI_LINK':
      return 'Check the USB cable between the ESP32 and the Pi and that the backend bridge is running. The ESP32 buffers frames meanwhile.';
    case 'BMS_LINK':
      return 'Check the DALY UART wiring to the ESP32 and that the BMS is awake. Its own protection keeps working without the link.';
    case 'SENSOR_FAULT':
      return 'Check the wiring and bus address of the sensor named above. Rules that need it are not evaluated meanwhile.';
    default: {
      const probe = hw.probes.find((p) => `TEMP_${p.id}` === ruleId);
      if (probe?.role === 'LOAD_HEATSINK') return 'Check the load-bank fins are clear and have air around them. A capacity test stops by itself above the critical level.';
      if (probe?.role === 'AMBIENT') return 'The bench is warm: improve airflow around the pack before charging or discharging.';
      return 'Pause the load or the charger until the cells cool; check the probe sits on the cell and airflow around the pack.';
    }
  }
}
