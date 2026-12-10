import { describe, expect, it } from 'vitest';
import { parseBackendHardwareConfig, BUNDLED_HARDWARE_RAW, type PackLayout } from '../config/hardware';
import { geometryFor, layoutProblem, packGeometry, type PackGeometry, type Vec3 } from '../pack/geometry';
import { buildPackView, groupTooltip, heatColor, heatIndex } from '../pack/packModel';
import { evaluateRules } from '../rules/ruleEngine';
import { buildUnavailableSnapshot } from '../services/snapshotBuilders';
import { designHw, hw, runSim, simSnapshot, T0 } from './helpers';

const settled = (
  scenario: Parameters<typeof runSim>[0]['scenario'],
  profile: Parameters<typeof runSim>[0]['profile'] = 'LOAD_DISCHARGE',
  cfg = hw
) => {
  const r = runSim({ profile, scenario, steps: 60, hw: cfg });
  const s = simSnapshot(r.last, profile, scenario ?? 'NORMAL', r.last.atMs, cfg);
  return { s, view: buildPackView(s, cfg, evaluateRules(s, cfg, { nowMs: r.last.atMs })) };
};
/** The design with probes on the cells, on the load heatsink and in the air (see helpers.ts). */
const designed = (scenario: Parameters<typeof runSim>[0]['scenario']) => settled(scenario, 'LOAD_DISCHARGE', designHw);

describe('pack view model', () => {
  it('as built: 4 series groups, and no probe is placed on a group, a heatsink or the air', () => {
    const { view } = settled('NORMAL');
    expect(view.groups.map((g) => g.id)).toEqual(['S1', 'S2', 'S3', 'S4']);
    // the DALY probes are in the pack, but where is not mapped: nothing is drawn onto a cell
    expect(view.groups.map((g) => g.probe)).toEqual([null, null, null, null]);
    expect(view.heatsink).toBeNull();
    expect(view.ambient).toBeNull();
    expect(view.probes.map((p) => [p.id, p.role])).toEqual([['T1', 'BMS_NTC'], ['T2', 'BMS_NTC'], ['T3', 'BMS_NTC'], ['T4', 'BMS_NTC']]);
    expect(view.probes.every((p) => typeof p.value === 'number')).toBe(true);
    expect(view.flow).toBe('discharge');
    expect(view.live).toBe(true);
  });

  it('as built: an overheating BMS probe alerts on the probe, never on a group', () => {
    const { view } = settled('CELL_OVERHEAT');
    // 48 °C warns on the pack limit; 20 °C above the other probes is also a critical spread
    expect(view.probes.find((p) => p.id === 'T1')!.alert).toBe('critical');
    expect(view.groups.every((g) => g.alert === 'none' && g.alertNames.length === 0)).toBe(true);
  });

  it('design config: each group is tinted by its nearest cell probe', () => {
    const { view } = designed('NORMAL');
    expect(view.groups.map((g) => g.id)).toEqual(['S1', 'S2', 'S3', 'S4']);
    expect(view.groups.map((g) => g.probe?.id)).toEqual(['T1', 'T1', 'T2', 'T2']);
    expect(view.heatsink?.id).toBe('T3');
    expect(view.ambient?.id).toBe('T4');
    expect(view.flow).toBe('discharge');
    expect(view.magnitude).toBeGreaterThan(0.3); // about 5.5 A against the 15 A discharge warning
    expect(view.live).toBe(true);
    expect(view.groups.every((g) => g.alert === 'none')).toBe(true);
  });

  it('charge flips the flow and keeps the magnitude', () => {
    const { view } = settled('NORMAL', 'CC_CV_CHARGE');
    expect(view.flow).toBe('charge');
    expect(view.current).toBeGreaterThan(0); // canonical: + = charge
  });

  it('design config: cell overheating pulses T1 and the groups next to it, not the others', () => {
    const { view } = designed('CELL_OVERHEAT');
    const t1 = view.probes.find((p) => p.id === 'T1')!;
    expect(t1.alert).toBe('critical'); // pack limit warning + probe spread critical
    expect(t1.heat!).toBeGreaterThan(1);
    expect(view.groups[0].alertNames.length).toBeGreaterThan(0);
    expect(view.groups[2].alertNames).toEqual([]);
  });

  it('cell imbalance under load: S3 reports its deviation in mV; at rest it pulses', () => {
    const built = settled('CELL_IMBALANCE').view;
    // under load 70 mV is a watch note (info), not an alert: the group is not pulsed
    expect(built.groups[2].alert).toBe('none');
    expect(built.groups[2].deviationMv!).toBeLessThan(-40);
    expect(groupTooltip(built.groups[2])).not.toMatch(/interpolated/); // no probe is mapped to S3
    const { view } = designed('CELL_IMBALANCE');
    expect(groupTooltip(view.groups[2])).toMatch(/S3 · 3\.\d{3} V · -\d+ mV vs mean · .*interpolated from T2/);
    const r = runSim({ profile: 'REST', scenario: 'CELL_IMBALANCE', steps: 60 });
    const s = simSnapshot(r.last, 'REST', 'CELL_IMBALANCE', r.last.atMs);
    expect(buildPackView(s, hw, evaluateRules(s, hw, { nowMs: r.last.atMs })).groups[2].alert).toBe('warning');
  });

  it('design config: heatsink hot pulses the heatsink, never a cell', () => {
    const { view } = designed('HEATSINK_HOT');
    expect(view.heatsink?.alert).toBe('warning');
    expect(view.groups.every((g) => g.alert === 'none' && g.alertNames.length === 0)).toBe(true);
  });

  it('design config, probe disconnected: S3/S4 temperature is unknown, not guessed', () => {
    const { view } = designed('PROBE_DISCONNECTED');
    expect(view.groups[2].probe?.value).toBeNull();
    expect(view.groups[2].probe?.heat).toBeNull();
    expect(groupTooltip(view.groups[2])).toMatch(/temperature unknown: T2 has no reading/);
    expect(heatColor(null)).toBe('#3a4440');
  });

  it('no data: dark and still', () => {
    const s = buildUnavailableSnapshot('HARDWARE', hw, 'Backend not connected', { backend: 'DOWN', stream: 'DOWN', bms: 'DOWN' });
    const view = buildPackView(s, hw, evaluateRules(s, hw, { nowMs: T0 }));
    expect(view.live).toBe(false);
    expect(view.flow).toBe('none');
    expect(view.magnitude).toBe(0);
    expect(view.soc).toBeNull();
    expect(view.groups.every((g) => g.voltage.value === null && g.deviationMv === null)).toBe(true);
    expect(view.reason).toBe('Backend not connected');
  });

  it('heat index: 0 cool, 1 at warning, 2 at critical', () => {
    expect(heatIndex(20, 45, 55)).toBe(0);
    expect(heatIndex(45, 45, 55)).toBe(1);
    expect(heatIndex(55, 45, 55)).toBe(2);
    expect(heatIndex(null, 45, 55)).toBeNull();
  });
});

/* ------------------------------------------------------------ physical layout */

/** The group a point of a lane is inside (cell centre within the group's footprint), or null. */
function groupAt(geo: PackGeometry, p: Vec3): string | null {
  const c = geo.cells.find((cell) => Math.abs(cell.x - p[0]) < 1e-6 && Math.abs(cell.z - p[2]) < 1e-6);
  return c ? geo.groups[c.group].id : null;
}
/** Order the lane visits the groups in, each group once. */
function visits(geo: PackGeometry, lane: Vec3[]): string[] {
  const out: string[] = [];
  for (const p of lane) {
    const g = groupAt(geo, p);
    if (g && out[out.length - 1] !== g) out.push(g);
  }
  return out;
}

describe('pack layout from shared/hardware.json', () => {
  const geo = geometryFor(hw);
  const byId = Object.fromEntries(geo.groups.map((g) => [g.id, g]));

  it('is drawn from pack_layout: two rows of six 32700 cells, 3 in parallel per group', () => {
    expect(geo.fromLayout).toBe(true);
    expect(geo.fallbackReason).toBeNull();
    expect([geo.rows, geo.cols, geo.cells.length]).toEqual([2, 6, 12]);
    expect(geo.cellR * 2).toBeCloseTo(3.2);
    expect(geo.cellH).toBeCloseTo(7.0);
    // every cell position is used once
    expect(new Set(geo.cells.map((c) => `${c.row}-${c.column}`)).size).toBe(12);
  });

  it('puts each group on its physical spot: S1 back right, S2 back left, S3 front left, S4 front right', () => {
    const at = (id: string) => [byId[id].row, byId[id].x > 0 ? 'right' : 'left'];
    expect(at('S1')).toEqual(['back', 'right']);
    expect(at('S2')).toEqual(['back', 'left']);
    expect(at('S3')).toEqual(['front', 'left']);
    expect(at('S4')).toEqual(['front', 'right']);
    // back row is away from the BMS (negative z), front row next to it
    expect(byId.S1.z).toBeLessThan(0);
    expect(byId.S4.z).toBeGreaterThan(0);
    expect(geo.bms?.side).toBe('front');
    expect(geo.bms!.z).toBeGreaterThan(byId.S4.z);
    // a group's three cells stand next to each other in one row (parallel along the row)
    for (const g of geo.groups) {
      const cs = geo.cells.filter((c) => c.group === g.index);
      expect(new Set(cs.map((c) => c.z)).size).toBe(1);
      expect(cs.map((c) => c.column)).toEqual(cs.map((c) => c.column).sort((a, b) => a - b));
      expect(cs[2].column - cs[0].column).toBe(2);
    }
    // labels go on the outside of each row
    expect(geo.groups.map((g) => g.labelSide)).toEqual(['back', 'back', 'front', 'front']);
  });

  it('has both terminals on the top plate at the same (right) end, with leads to the BMS', () => {
    const [bMinus, bPlus] = geo.terminals;
    expect([bMinus.id, bMinus.group, bMinus.plate, bMinus.end]).toEqual(['B-', 0, 'top', 'right']);
    expect([bPlus.id, bPlus.group, bPlus.plate, bPlus.end]).toEqual(['B+', 3, 'top', 'right']);
    expect(bMinus.at[0]).toBeCloseTo(bPlus.at[0]);
    expect(bMinus.at[0]).toBeGreaterThan(Math.max(...geo.cells.map((c) => c.x)));
    expect(bMinus.at[1]).toBeCloseTo(geo.plateY.top);
    expect(bMinus.at[2]).toBeCloseTo(byId.S1.z);
    expect(bPlus.at[2]).toBeCloseTo(byId.S4.z);
    for (const t of geo.terminals) expect(t.lead[t.lead.length - 1][2]).toBeCloseTo(geo.bms!.z);
    // the two leads do not run on top of each other
    expect(bMinus.lead[1][0]).not.toBeCloseTo(bPlus.lead[1][0]);
  });

  it('joins the groups like the real pack: bottom strips along the rows, top straps on the left', () => {
    const bottom = geo.strips.filter((s) => s.plate === 'bottom');
    const full = (z: number) => bottom.find((s) => Math.abs(s.a[1] - z) < 1e-6 && Math.abs(s.b[1] - z) < 1e-6);
    const xMin = Math.min(...geo.cells.map((c) => c.x));
    const xMax = Math.max(...geo.cells.map((c) => c.x));
    // S1-S2: one strip along the whole back row; S3-S4: one along the whole front row
    expect([full(byId.S1.z)!.a[0], full(byId.S1.z)!.b[0]]).toEqual([xMin, xMax]);
    expect([full(byId.S4.z)!.a[0], full(byId.S4.z)!.b[0]]).toEqual([xMin, xMax]);
    expect(bottom).toHaveLength(2);
    // S2-S3: three diagonal straps on the top plate, all on the left half
    const straps = geo.strips.filter((s) => s.kind === 'strap');
    expect(straps).toHaveLength(3);
    for (const s of straps) {
      expect(s.plate).toBe('top');
      expect(s.a[1]).toBeCloseTo(byId.S2.z);
      expect(s.b[1]).toBeCloseTo(byId.S3.z);
      expect(s.a[0]).not.toBeCloseTo(s.b[0]); // diagonal
      expect(Math.max(s.a[0], s.b[0])).toBeLessThan(0);
    }
    // top plate: the B- tab on S1's strip and the B+ tab on S4's strip
    const tabs = geo.strips.filter((s) => s.kind === 'tab');
    expect(tabs.map((s) => [s.plate, s.a[1]])).toEqual([['top', byId.S1.z], ['top', byId.S4.z]]);
  });

  it('runs the current B- -> S1 -> S2 -> S3 -> S4 -> B+ in a U, entering and leaving each group at the right plate', () => {
    expect(geo.seriesPath).toEqual(['B-', 'S1', 'S2', 'S3', 'S4', 'B+']);
    expect(geo.groups.map((g) => [g.id, g.enter, g.exit])).toEqual([
      ['S1', 'top', 'bottom'],
      ['S2', 'bottom', 'top'],
      ['S3', 'top', 'bottom'],
      ['S4', 'bottom', 'top'],
    ]);
    expect(geo.lanes).toHaveLength(3);
    for (const lane of geo.lanes) {
      expect(visits(geo, lane)).toEqual(['S1', 'S2', 'S3', 'S4']);
      // starts at the B- tab, ends at the B+ tab, both on the top plate at the right end
      expect(lane[0][0]).toBeCloseTo(geo.terminals[0].at[0]);
      expect(lane[0][2]).toBeCloseTo(byId.S1.z);
      expect(lane[lane.length - 1][2]).toBeCloseTo(byId.S4.z);
      expect(lane[0][1]).toBeCloseTo(geo.pathY.top);
      expect(lane[lane.length - 1][1]).toBeCloseTo(geo.pathY.top);
      // the only row change is the cross on the left, on the top plate
      const crossings = lane.slice(1).flatMap((to, i) => (Math.abs(to[2] - lane[i][2]) > 1e-6 ? [{ from: lane[i], to }] : []));
      expect(crossings).toHaveLength(1);
      const { from, to } = crossings[0];
      expect(from[1]).toBeCloseTo(geo.pathY.top);
      expect(to[1]).toBeCloseTo(geo.pathY.top);
      expect(Math.max(from[0], to[0])).toBeLessThan(0);
      // each cell: in at its group's enter plate, out at its exit plate
      for (const g of geo.groups) {
        const ys = lane.filter((p) => groupAt(geo, p) === g.id).map((p) => p[1]);
        expect(ys).toEqual([geo.pathY[g.enter], geo.pathY[g.exit]]);
      }
    }
  });

  it('another layout is a JSON change: an 8S U-shaped pack of two rows of twelve', () => {
    const raw = structuredClone(BUNDLED_HARDWARE_RAW);
    raw.pack.series_count = 8;
    const ids = Array.from({ length: 8 }, (_, k) => `S${k + 1}`);
    const cols = (start: number) => [start, start + 1, start + 2];
    raw.pack_layout = {
      ...raw.pack_layout,
      cells_per_row: 12,
      groups: [
        ...[10, 7, 4, 1].map((c, k) => ({ id: ids[k], row: 'back', side: k < 2 ? 'right' : 'left', columns: cols(c), terminal: k === 0 ? 'B-' : null })),
        ...[1, 4, 7, 10].map((c, k) => ({ id: ids[k + 4], row: 'front', side: k < 2 ? 'left' : 'right', columns: cols(c), terminal: k === 3 ? 'B+' : null })),
      ],
      links: ids.slice(0, -1).map((id, k) => ({ from: id, to: ids[k + 1], plate: k % 2 === 0 ? 'bottom' : 'top', shape: '', balance_lead: `B${k + 1}` })),
      terminals: [
        { ...raw.pack_layout.terminals[0], group: 'S1' },
        { ...raw.pack_layout.terminals[1], group: 'S8' },
      ],
      series_path: ['B-', ...ids, 'B+'],
    } as typeof raw.pack_layout;
    const hw8 = parseBackendHardwareConfig(raw)!;
    const g8 = geometryFor(hw8);
    expect(g8.fromLayout).toBe(true);
    expect([g8.rows, g8.cols, g8.cells.length]).toEqual([2, 12, 24]);
    for (const lane of g8.lanes) expect(visits(g8, lane)).toEqual(ids);
    expect(g8.terminals.map((t) => t.end)).toEqual(['right', 'right']);
  });

  it('without a usable layout the groups stand in a line, and the view says why', () => {
    const raw = structuredClone(BUNDLED_HARDWARE_RAW);
    raw.pack.series_count = 8; // 8S, but the document still describes the 4S pack
    const hw8 = parseBackendHardwareConfig(raw)!;
    expect(layoutProblem(hw8.packLayout, 8, 3)).toMatch(/4 groups, the pack has 8/);
    const g8 = geometryFor(hw8);
    expect(g8.fromLayout).toBe(false);
    expect(g8.groups.map((g) => g.id)).toEqual(['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']);
    expect(g8.groups.every((g, k) => k === 0 || g.x > g8.groups[k - 1].x)).toBe(true);
    for (const lane of g8.lanes) expect(visits(g8, lane)).toEqual(g8.groups.map((g) => g.id));
    expect(packGeometry(null, 4, 3).fallbackReason).toMatch(/No pack layout/);
    // a layout that enters and leaves a group on the same plate is refused, not drawn wrong
    const bad = structuredClone(hw.packLayout!) as PackLayout;
    bad.links = bad.links.map((l) => ({ ...l, plate: 'top' }));
    expect(layoutProblem(bad, 4, 3)).toMatch(/same plate/);
  });
});
