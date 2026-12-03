/**
 * The pack in 3D (three.js via React Three Fiber), drawn from the layout model in
 * geometry.ts (shared/hardware.json "pack_layout"): cells where they stand, nickel strips
 * and straps on the plates they are on, the B- / B+ tabs and leads to the BMS, and the
 * current moving along the series path. Loaded lazily: three.js is only downloaded when
 * this component is used.
 *
 * Performance: instanced cells / cores / caps / rings / particles, devicePixelRatio capped
 * at 1.5, frameloop "demand" (a frame is drawn only when data changes or something is
 * actually moving), and no frames at all while off screen or in a hidden tab.
 */
import { recordCost } from '../dev/frameCost';
import { Html, OrbitControls } from '@react-three/drei';
import { advance, Canvas, invalidate, useFrame, useThree } from '@react-three/fiber';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { fmt } from '../lib/format';
import { laneDirection, samplePath, type PackGeometry } from './geometry';
import { FLOW_COLOR, groupTooltip, heatColor, type AlertLevel, type PackView } from './packModel';
import { PROBE_MS } from './renderer';

export interface Pack3DProps {
  view: PackView;
  geo: PackGeometry;
  seriesCount: number;
  parallelCount: number;
  hover: number | null;
  focus: number | null;
  onHover: (i: number | null) => void;
  onFocus: (i: number | null) => void;
  reducedMotion: boolean;
  /** Visible and tab shown: otherwise no frames are drawn. */
  active: boolean;
  /** Measure the first 2 s and report a slow device. */
  probe: boolean;
  onProbeResult: (meanMs: number | null) => void;
}

/** Camera direction from the pack centre: from the front right (the terminal end), above. */
const HOME_DIR = new THREE.Vector3(14.9, 14.5, 24.5).normalize();
const PARTICLES_PER_LANE = 70;
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpV = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const tmpC = new THREE.Color();

/* ------------------------------------------------------------------ helpers */

function floorTexture(): THREE.CanvasTexture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(size / 2, size / 2, 10, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(26,34,35,0.95)');
  grad.addColorStop(0.55, 'rgba(13,17,18,0.6)');
  grad.addColorStop(1, 'rgba(7,9,10,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  // olivine lattice hairlines on the plinth
  g.strokeStyle = 'rgba(138,150,142,0.14)';
  g.lineWidth = 1;
  const sp = 26;
  const h = (sp * Math.sqrt(3)) / 2;
  for (let r = 0; r * h < size; r++) {
    for (let col = 0; col * sp < size; col++) {
      const x = col * sp + (r % 2 ? sp / 2 : 0);
      const y = r * h;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + sp / 2, y + h);
      g.moveTo(x, y);
      g.lineTo(x - sp / 2, y + h);
      g.stroke();
    }
  }
  const mask = g.createRadialGradient(size / 2, size / 2, size * 0.2, size / 2, size / 2, size / 2);
  mask.addColorStop(0, 'rgba(0,0,0,0)');
  mask.addColorStop(1, 'rgba(7,9,10,1)');
  g.globalCompositeOperation = 'destination-out';
  g.fillStyle = mask;
  g.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function useDisposable<T extends { dispose: () => void }>(make: () => T, deps: unknown[]): T {
  const value = useMemo(make, deps); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => value.dispose(), [value]);
  return value;
}

/* ------------------------------------------------------------------ cells */

function Cells({ view, geo, hover, focus, onHover, onFocus }: {
  view: PackView; geo: PackGeometry; hover: number | null; focus: number | null;
  onHover: (i: number | null) => void; onFocus: (i: number | null) => void;
}) {
  const P = geo.parallelCount;
  const count = geo.cells.length;
  const CELL_R = geo.cellR;
  const CELL_H = geo.cellH;
  const shellRef = useRef<THREE.InstancedMesh>(null);
  const coreRef = useRef<THREE.InstancedMesh>(null);
  const capRef = useRef<THREE.InstancedMesh>(null);
  const rimRef = useRef<THREE.InstancedMesh>(null);
  const surfRef = useRef<THREE.InstancedMesh>(null);

  const shellGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R, CELL_R, CELL_H, 40, 1, true).translate(0, CELL_H / 2, 0), [CELL_R, CELL_H]);
  const coreGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R * 0.66, CELL_R * 0.66, 1, 28).translate(0, 0.5, 0), [CELL_R]);
  const capGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R * 1.01, CELL_R * 1.01, 0.24, 40), [CELL_R]);
  const rimGeo = useDisposable(() => new THREE.TorusGeometry(CELL_R, 0.045, 6, 48).rotateX(Math.PI / 2), [CELL_R]);
  const surfGeo = useDisposable(() => new THREE.TorusGeometry(CELL_R * 0.66, 0.06, 6, 40).rotateX(Math.PI / 2), [CELL_R]);

  const shellMat = useDisposable(
    () => new THREE.MeshStandardMaterial({ color: '#203033', transparent: true, opacity: 0.38, roughness: 0.12, metalness: 0.35, depthWrite: false, side: THREE.DoubleSide }),
    []
  );
  const coreMat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.78, depthWrite: false, toneMapped: false }), []);
  const capMat = useDisposable(() => new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.6 }), []);
  const rimMat = useDisposable(() => new THREE.MeshBasicMaterial({ color: '#3a4a4c', transparent: true, opacity: 0.9 }), []);
  const surfMat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, toneMapped: false }), []);

  // Static transforms: shells and rims (top and bottom)
  useLayoutEffect(() => {
    const shell = shellRef.current;
    const rim = rimRef.current;
    if (!shell || !rim) return;
    geo.cells.forEach(({ x, z }, i) => {
      tmpM.makeTranslation(x, 0, z);
      shell.setMatrixAt(i, tmpM);
      tmpM.makeTranslation(x, CELL_H, z);
      rim.setMatrixAt(i * 2, tmpM);
      tmpM.makeTranslation(x, 0.02, z);
      rim.setMatrixAt(i * 2 + 1, tmpM);
    });
    shell.instanceMatrix.needsUpdate = true;
    rim.instanceMatrix.needsUpdate = true;
    shell.computeBoundingSphere();
  }, [geo, CELL_H]);

  // Data-driven: SoC core height, flow colour, cap temperature tint
  const flowCol = view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none;
  useLayoutEffect(() => {
    const core = coreRef.current;
    const surf = surfRef.current;
    const cap = capRef.current;
    if (!core || !surf || !cap) return;
    const maxH = CELL_H - 0.9;
    const socFrac = view.soc === null ? 0 : view.soc / 100;
    const h = Math.max(0.02, socFrac * maxH);
    const glow = view.live ? 0.42 + view.magnitude * 0.5 : 0.25;
    geo.cells.forEach(({ x, z, group: k }, i) => {
      const g = view.groups[k];
      const emphasised = focus === null || focus === k;
      {
        tmpM.compose(tmpV.set(x, 0.42, z), tmpQ.identity(), tmpS.set(1, h, 1));
        core.setMatrixAt(i, tmpM);
        // light inside the glass: brighter while current flows (|I|), dim when not focused
        tmpC.set(view.soc === null ? '#2a3331' : flowCol).multiplyScalar(emphasised ? glow : glow * 0.25);
        core.setColorAt(i, tmpC);
        tmpM.compose(tmpV.set(x, 0.42 + h, z), tmpQ.identity(), tmpS.set(1, 1, 1));
        surf.setMatrixAt(i, tmpM);
        surf.setColorAt(i, tmpC.set(view.soc === null ? '#2a3331' : flowCol).multiplyScalar(emphasised ? 1.4 : 0.4));
        tmpM.makeTranslation(x, CELL_H + 0.12, z);
        cap.setMatrixAt(i, tmpM);
        cap.setColorAt(i, tmpC.set(heatColor(g?.probe?.heat ?? null)).multiplyScalar(emphasised ? 1 : 0.5));
      }
    });
    for (const mesh of [core, surf, cap]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    invalidate();
  }, [view, geo, CELL_H, focus, flowCol]);

  const groupOf = (instanceId: number | undefined) => (instanceId === undefined ? null : Math.floor(instanceId / P));

  return (
    <group>
      <instancedMesh ref={coreRef} args={[coreGeo, coreMat, count]} frustumCulled={false} />
      <instancedMesh ref={surfRef} args={[surfGeo, surfMat, count]} frustumCulled={false} />
      <instancedMesh ref={capRef} args={[capGeo, capMat, count]} frustumCulled={false} />
      <instancedMesh ref={rimRef} args={[rimGeo, rimMat, count * 2]} frustumCulled={false} />
      <instancedMesh
        ref={shellRef}
        args={[shellGeo, shellMat, count]}
        frustumCulled={false}
        onPointerMove={(e) => {
          e.stopPropagation();
          const g = groupOf(e.instanceId);
          if (g !== hover) onHover(g);
          document.body.style.cursor = 'pointer';
        }}
        onPointerOut={() => {
          onHover(null);
          document.body.style.cursor = '';
        }}
        onClick={(e) => {
          e.stopPropagation();
          const g = groupOf(e.instanceId);
          onFocus(g === focus ? null : g);
        }}
      />
    </group>
  );
}

/* ----------------------------------------------- strips, straps, leads, BMS */

/** Nickel strips and straps on both plates, the terminal tabs, the leads and the BMS board. */
function Wiring({ geo }: { geo: PackGeometry }) {
  const stripRef = useRef<THREE.InstancedMesh>(null);
  const mat = useDisposable(() => new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.42, metalness: 0.35 }), []);
  const leadMat = useDisposable(() => new THREE.MeshStandardMaterial({ color: '#56625e', roughness: 0.55, metalness: 0.25 }), []);
  const bmsMat = useDisposable(() => new THREE.MeshStandardMaterial({ color: '#1c2a2b', roughness: 0.7, metalness: 0.15, transparent: true, opacity: 0.9 }), []);
  const geoBox = useDisposable(() => new THREE.BoxGeometry(1, 0.07, 1), []);
  const leadGeos = useMemo(
    () =>
      geo.terminals.map((t) => {
        const path = new THREE.CurvePath<THREE.Vector3>();
        for (let i = 1; i < t.lead.length; i++) path.add(new THREE.LineCurve3(new THREE.Vector3(...t.lead[i - 1]), new THREE.Vector3(...t.lead[i])));
        return new THREE.TubeGeometry(path, 24, 0.16, 8, false);
      }),
    [geo]
  );
  useEffect(() => () => leadGeos.forEach((g) => g.dispose()), [leadGeos]);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    geo.strips.forEach((st, i) => {
      const dx = st.b[0] - st.a[0];
      const dz = st.b[1] - st.a[1];
      const len = Math.hypot(dx, dz);
      // a strip covers the cell ends it joins; a strap or a tab runs end to end
      const sx = st.kind === 'strip' ? len + 0.95 : len + 0.5;
      tmpQ.setFromAxisAngle(tmpV.set(0, 1, 0), -Math.atan2(dz, dx));
      tmpM.compose(tmpV.set((st.a[0] + st.b[0]) / 2, geo.plateY[st.plate] + (st.kind === 'strap' ? 0.06 : 0), (st.a[1] + st.b[1]) / 2), tmpQ, tmpS.set(sx, 1, st.kind === 'strap' ? 0.7 : 0.95));
      strip.setMatrixAt(i, tmpM);
      strip.setColorAt(i, tmpC.set(st.kind === 'tab' ? '#c9b07a' : '#8b968f'));
    });
    strip.instanceMatrix.needsUpdate = true;
    if (strip.instanceColor) strip.instanceColor.needsUpdate = true;
  }, [geo]);
  const b = geo.bms;
  return (
    <group>
      <instancedMesh ref={stripRef} args={[geoBox, mat, geo.strips.length]} frustumCulled={false} />
      {leadGeos.map((g, i) => (
        <mesh key={geo.terminals[i].id} geometry={g} material={leadMat} />
      ))}
      {b && (
        <mesh position={[(b.x0 + b.x1) / 2, 0.15, b.z]} material={bmsMat}>
          <boxGeometry args={[b.x1 - b.x0, 0.3, b.depth]} />
        </mesh>
      )}
    </group>
  );
}

/* --------------------------------------------------------------- particles */

function Particles({ view, geo, reducedMotion }: { view: PackView; geo: PackGeometry; reducedMotion: boolean }) {
  const ref = useRef<THREE.InstancedMesh>(null);
  const P = geo.parallelCount;
  // discharge: B- -> S1 -> ... -> Sn -> B+ (phase grows); charge runs the same lanes backwards
  const lanes = useMemo(() => geo.lanes.map(samplePath), [geo]);
  const count = PARTICLES_PER_LANE * P;
  // evenly spaced, so a still frame shows continuous streams (one per parallel lane)
  const phase = useRef(new Float32Array(count).map((_, i) => (i % PARTICLES_PER_LANE) / PARTICLES_PER_LANE + (Math.floor(i / PARTICLES_PER_LANE) / P) / PARTICLES_PER_LANE));
  const dot = useDisposable(() => new THREE.SphereGeometry(0.12, 8, 6), []);
  const mat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), []);
  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge');
  const dir = laneDirection(view.flow);

  const place = (advance: number) => {
    const mesh = ref.current;
    if (!mesh) return;
    const size = 0.6 + view.magnitude * 0.9;
    for (let i = 0; i < count; i++) {
      phase.current[i] = (phase.current[i] + advance + 1) % 1;
      const lane = lanes[Math.floor(i / PARTICLES_PER_LANE)];
      const [x, y, z] = lane.at(phase.current[i]);
      tmpM.compose(tmpV.set(x, y, z), tmpQ.identity(), tmpS.setScalar(size));
      mesh.setMatrixAt(i, tmpM);
    }
    mesh.instanceMatrix.needsUpdate = true;
  };

  useLayoutEffect(() => {
    mat.color.set(view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none);
    mat.opacity = !view.live ? 0 : moving ? 0.55 + view.magnitude * 0.45 : 0.18;
    place(0);
    invalidate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, moving, mat]);

  useFrame((_, delta) => {
    if (!moving || reducedMotion) return;
    // laps per second scale with |I|: about one lap every 4 s at the 8 A warning level
    const speed = (0.025 + 0.22 * view.magnitude) / (lanes[0].length / 40);
    place(dir * speed * Math.min(delta, 0.05));
  });

  return <instancedMesh ref={ref} args={[dot, mat, count]} frustumCulled={false} renderOrder={10} />;
}

/* ------------------------------------------------------------------ alerts */

/** An alert ring around a group's footprint (an ellipse rx by rz). */
function Pulse({ position, level, reducedMotion, rx, rz }: { position: [number, number, number]; level: AlertLevel; reducedMotion: boolean; rx: number; rz: number }) {
  const ref = useRef<THREE.Mesh>(null);
  const mat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, toneMapped: false }), []);
  const geo = useDisposable(() => new THREE.TorusGeometry(1, 0.07 / Math.min(rx, rz), 8, 72).rotateX(Math.PI / 2).scale(rx, 1, rz), [rx, rz]);
  mat.color.set(level === 'critical' ? '#ff6a5a' : '#ffb547');
  useFrame(({ clock }) => {
    if (!ref.current) return;
    if (reducedMotion) {
      ref.current.scale.setScalar(1.08);
      mat.opacity = 0.85;
      return;
    }
    const t = (clock.elapsedTime % 1.6) / 1.6;
    ref.current.scale.setScalar(0.95 + t * 0.35);
    mat.opacity = (1 - t) * 0.95;
  });
  return <mesh ref={ref} position={position} geometry={geo} material={mat} />;
}

/* ----------------------------------------------------------- camera / frames */

/** Where the camera looks: the middle of the pack and its leads, a little below the top plate. */
function homeTarget(geo: PackGeometry): THREE.Vector3 {
  const b = geo.bounds;
  return new THREE.Vector3((b.x0 + b.x1) / 2, geo.cellH * 0.4, (b.z0 + b.z1) / 2);
}

/** Far enough back to keep the whole pack in frame; narrow viewports (phones) need more. */
function homeCamera(geo: PackGeometry, aspect: number): THREE.Vector3 {
  const b = geo.bounds;
  const span = Math.max(b.x1 - b.x0, (b.z1 - b.z0) * 1.6, geo.cellH * 2);
  const k = Math.min(1.9, Math.max(1, 1.42 / Math.max(0.3, aspect)));
  return homeTarget(geo).add(HOME_DIR.clone().multiplyScalar(span * 1.7 * k));
}

function CameraRig({ focus, geo, controls }: { focus: number | null; geo: PackGeometry; controls: React.RefObject<OrbitControlsImpl> }) {
  const { camera, size } = useThree();
  const aspect = size.width / Math.max(1, size.height);
  const goal = useRef({ target: homeTarget(geo), camera: homeCamera(geo, aspect), active: true });
  useEffect(() => {
    const g = focus === null ? undefined : geo.groups[focus];
    if (!g) {
      goal.current = { target: homeTarget(geo), camera: homeCamera(geo, aspect), active: true };
    } else {
      const target = new THREE.Vector3(g.x, geo.cellH * 0.5, g.z);
      const k = Math.min(1.6, Math.max(1, 1.4 / Math.max(0.3, aspect)));
      goal.current = { target, camera: target.clone().add(new THREE.Vector3(8.5, 6.5, 14).multiplyScalar(k)), active: true };
    }
    invalidate();
  }, [focus, geo, aspect]);
  useFrame((_, delta) => {
    const g = goal.current;
    const c = controls.current;
    if (!g.active || !c) return;
    const k = 1 - Math.pow(0.0015, Math.min(delta, 0.05));
    c.target.lerp(g.target, k);
    camera.position.lerp(g.camera, k);
    c.update();
    if (c.target.distanceTo(g.target) < 0.01 && camera.position.distanceTo(g.camera) < 0.02) g.active = false;
    else invalidate();
  });
  return null;
}

/** Keeps frames coming only while something actually moves. */
function FrameDriver({ running }: { running: boolean }) {
  useEffect(() => {
    if (!running) return;
    let raf = requestAnimationFrame(function tick() {
      invalidate();
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [running]);
  return null;
}

function Probe({ enabled, onResult }: { enabled: boolean; onResult: (ms: number | null) => void }) {
  const samples = useRef<number[]>([]);
  const start = useRef<number | null>(null);
  const done = useRef(!enabled);
  useFrame((_, delta) => {
    if (done.current) return;
    const now = performance.now();
    if (start.current === null) start.current = now;
    samples.current.push(delta * 1000);
    if (now - start.current >= PROBE_MS) {
      done.current = true;
      const usable = samples.current.slice(3); // skip shader-compile frames
      const mean = usable.length >= 10 ? usable.reduce((a, b) => a + b, 0) / usable.length : null;
      onResult(mean);
    }
  });
  return <FrameDriver running={enabled && !done.current} />;
}

/* -------------------------------------------------------------------- scene */

function Scene(props: Pack3DProps & { controls: React.RefObject<OrbitControlsImpl> }) {
  const { view, geo, hover, focus, onHover, onFocus, reducedMotion, controls } = props;
  const floor = useDisposable(floorTexture, []);
  const idleSince = useRef(performance.now());
  const flowCol = view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none;
  const target = useMemo(() => homeTarget(geo), [geo]);
  const CELL_H = geo.cellH;

  // alert rings girdle the cells of the group they belong to (half way up, clear of the straps)
  const pulses: { key: string; pos: [number, number, number]; level: AlertLevel; rx: number; rz: number }[] = [];
  view.groups.forEach((g, k) => {
    const s = geo.groups[k];
    if (g.alert !== 'none' && s) pulses.push({ key: g.id, pos: [s.x, CELL_H * 0.5, s.z], level: g.alert, rx: s.halfX + 0.5, rz: s.halfZ + 0.4 });
  });

  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge') && !reducedMotion;
  const orbit = view.live && !reducedMotion && focus === null;
  const running = props.active && (moving || orbit || (pulses.length > 0 && !reducedMotion));

  useEffect(() => {
    invalidate();
  }, [view, hover, focus]);

  const tooltipGroup = hover ?? focus;
  const tg = tooltipGroup !== null ? view.groups[tooltipGroup] : null;
  const tgSpot = tg ? geo.groups[tg.index] : null;
  // back-row labels float above the back edge, front-row ones sit on the plinth in front
  const labelAt = (k: number): [number, number, number] => {
    const s = geo.groups[k];
    return s.labelSide === 'back' ? [s.x, CELL_H + 1.3, s.z - s.halfZ] : [s.x, -0.3, s.z + s.halfZ + 1.3];
  };
  const floorSize = Math.max(46, (geo.bounds.x1 - geo.bounds.x0) * 2.1);

  return (
    <>
      <color attach="background" args={['#07090a']} />
      <fog attach="fog" args={['#07090a', 30, 64]} />
      <ambientLight intensity={0.45} />
      <directionalLight position={[8, 14, 10]} intensity={1.15} />
      <directionalLight position={[-10, 6, -8]} intensity={0.35} color="#4fd8e8" />
      <pointLight position={[target.x, 3.6, target.z]} color={flowCol} intensity={view.live ? 14 + view.magnitude * 50 : 0} distance={18} decay={2} />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[target.x, -0.32, target.z]}>
        <planeGeometry args={[floorSize, floorSize]} />
        <meshBasicMaterial map={floor} transparent depthWrite={false} />
      </mesh>

      <Cells view={view} geo={geo} hover={hover} focus={focus} onHover={onHover} onFocus={onFocus} />
      <Wiring geo={geo} />
      <Particles view={view} geo={geo} reducedMotion={reducedMotion} />

      {pulses.map((p) => (
        <Pulse key={p.key} position={p.pos} level={p.level} reducedMotion={reducedMotion} rx={p.rx} rz={p.rz} />
      ))}

      {/* group labels on the plinth, on the outer side of each group's row */}
      {view.groups.map((g, k) =>
        geo.groups[k] ? (
          <Html key={g.id} position={labelAt(k)} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
            <div className="o-pack3d__tag" data-active={tooltipGroup === k || undefined} data-alert={g.alert !== 'none' ? g.alert : undefined}>
              <b>{g.id}</b>
              <span>{fmt(g.voltage.value, 'V', 3)}</span>
            </div>
          </Html>
        ) : null
      )}
      {/* terminal tabs and the BMS */}
      {geo.terminals.map((t) => (
        <Html key={t.id} position={[t.at[0], t.at[1] + 0.9, t.at[2]]} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
          <div className="o-pack3d__term">{t.id.replace('-', '\u2212')}</div>
        </Html>
      ))}
      {geo.bms && (
        <Html position={[(geo.bms.x0 + geo.bms.x1) / 2, 0.4, geo.bms.z]} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
          <div className="o-pack3d__term o-pack3d__term--bms">BMS</div>
        </Html>
      )}
      {tg && tgSpot && (
        <Html position={[tgSpot.x, CELL_H + 2.6, tgSpot.z]} center zIndexRange={[3, 0]} style={{ pointerEvents: 'none' }}>
          <div className="o-pack3d__tip" role="tooltip">{groupTooltip(tg)}</div>
        </Html>
      )}

      <OrbitControls
        ref={controls}
        enablePan={false}
        enableZoom={false}
        enableDamping
        dampingFactor={0.08}
        minPolarAngle={0.35}
        maxPolarAngle={1.42}
        target={target}
        autoRotate={orbit && performance.now() - idleSince.current > 0}
        autoRotateSpeed={0.35}
        onStart={() => {
          idleSince.current = performance.now() + 60_000;
        }}
        onEnd={() => {
          idleSince.current = performance.now() + 4000;
        }}
        onChange={() => invalidate()}
      />
      <CameraRig focus={focus} geo={geo} controls={controls} />
      <FrameDriver running={running} />
      <Probe enabled={props.probe && props.active} onResult={props.onProbeResult} />
    </>
  );
}

// Development only: render frames by hand (screenshots of a background tab, where the
// browser stops animation frames). Not included in production builds.
if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as { __bvAdvance?: (n?: number) => void }).__bvAdvance = (n = 1) => {
    for (let i = 0; i < n; i++) advance(performance.now() + i * 16, true);
  };
}

export default function Pack3D(props: Pack3DProps) {
  const controls = useRef<OrbitControlsImpl>(null);
  return (
    <Canvas
      className="o-pack3d"
      dpr={[1, 1.5]}
      frameloop={props.active ? 'demand' : 'never'}
      camera={{ position: homeCamera(props.geo, 1.6).toArray(), fov: 30, near: 0.5, far: 160 }}
      gl={{ antialias: true, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: import.meta.env.DEV }}
      onPointerMissed={() => props.onHover(null)}
      onCreated={
        import.meta.env.DEV
          ? ({ gl }) => {
              // development only (and recorded only with ?probe): time each render call
              const render = gl.render.bind(gl);
              gl.render = (scene, camera) => {
                const t0 = performance.now();
                render(scene, camera);
                recordCost('pack3d', performance.now() - t0);
              };
            }
          : undefined
      }
      aria-hidden="true"
    >
      <Scene {...props} controls={controls} />
    </Canvas>
  );
}
