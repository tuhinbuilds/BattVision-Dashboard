/**
 * The 4S2P pack in 3D (three.js via React Three Fiber). Loaded lazily: three.js is only
 * downloaded when this component is used.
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
import { CELL_H, CELL_R, busbarOnTop, cellZ, currentPath, groupX, samplePath, PARALLEL_PITCH } from './geometry';
import { FLOW_COLOR, groupTooltip, heatColor, type AlertLevel, type PackView } from './packModel';
import { PROBE_MS } from './renderer';

export interface Pack3DProps {
  view: PackView;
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

const HOME_TARGET = new THREE.Vector3(2.6, 2.8, 0);
const HOME_CAMERA = new THREE.Vector3(17.5, 13.5, 24.5);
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

function Cells({ view, S, P, hover, focus, onHover, onFocus }: {
  view: PackView; S: number; P: number; hover: number | null; focus: number | null;
  onHover: (i: number | null) => void; onFocus: (i: number | null) => void;
}) {
  const count = S * P;
  const shellRef = useRef<THREE.InstancedMesh>(null);
  const coreRef = useRef<THREE.InstancedMesh>(null);
  const capRef = useRef<THREE.InstancedMesh>(null);
  const rimRef = useRef<THREE.InstancedMesh>(null);
  const surfRef = useRef<THREE.InstancedMesh>(null);

  const shellGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R, CELL_R, CELL_H, 40, 1, true).translate(0, CELL_H / 2, 0), []);
  const coreGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R * 0.66, CELL_R * 0.66, 1, 28).translate(0, 0.5, 0), []);
  const capGeo = useDisposable(() => new THREE.CylinderGeometry(CELL_R * 1.01, CELL_R * 1.01, 0.24, 40), []);
  const rimGeo = useDisposable(() => new THREE.TorusGeometry(CELL_R, 0.045, 6, 48).rotateX(Math.PI / 2), []);
  const surfGeo = useDisposable(() => new THREE.TorusGeometry(CELL_R * 0.66, 0.06, 6, 40).rotateX(Math.PI / 2), []);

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
    for (let k = 0; k < S; k++) {
      for (let p = 0; p < P; p++) {
        const i = k * P + p;
        const x = groupX(k, S);
        const z = cellZ(p, P);
        tmpM.makeTranslation(x, 0, z);
        shell.setMatrixAt(i, tmpM);
        tmpM.makeTranslation(x, CELL_H, z);
        rim.setMatrixAt(i * 2, tmpM);
        tmpM.makeTranslation(x, 0.02, z);
        rim.setMatrixAt(i * 2 + 1, tmpM);
      }
    }
    shell.instanceMatrix.needsUpdate = true;
    rim.instanceMatrix.needsUpdate = true;
    shell.computeBoundingSphere();
  }, [S, P]);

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
    for (let k = 0; k < S; k++) {
      const g = view.groups[k];
      const emphasised = focus === null || focus === k;
      for (let p = 0; p < P; p++) {
        const i = k * P + p;
        const x = groupX(k, S);
        const z = cellZ(p, P);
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
    }
    for (const mesh of [core, surf, cap]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    invalidate();
  }, [view, S, P, focus, flowCol]);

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

/* --------------------------------------------------------------- busbars */

function Busbars({ S, P }: { S: number; P: number }) {
  const stripRef = useRef<THREE.InstancedMesh>(null);
  const mat = useDisposable(() => new THREE.MeshStandardMaterial({ color: '#8b968f', roughness: 0.42, metalness: 0.35 }), []);
  const leadMat = useDisposable(() => new THREE.MeshStandardMaterial({ color: '#1e2627', roughness: 0.6, metalness: 0.2 }), []);
  const geo = useDisposable(() => new THREE.BoxGeometry(1, 0.07, 1), []);
  const span = (P - 1) * PARALLEL_PITCH;
  const lastTop = !busbarOnTop(S - 2);
  // [x, y, z, sx, sz] for every nickel strip
  const strips = useMemo(() => {
    const out: [number, number, number, number, number][] = [];
    const yOf = (top: boolean) => (top ? CELL_H + 0.3 : -0.12);
    for (let k = 0; k < S - 1; k++) {
      const y = yOf(busbarOnTop(k));
      const xa = groupX(k, S);
      const xb = groupX(k + 1, S);
      for (let p = 0; p < P; p++) out.push([(xa + xb) / 2, y, cellZ(p, P), xb - xa, 0.95]);
      out.push([xa, y, 0, 0.95, span + 0.95]);
      out.push([xb, y, 0, 0.95, span + 0.95]);
    }
    // B- under S1 and B+ on the free end of Sn
    out.push([groupX(0, S), yOf(false), 0, 0.95, span + 0.95]);
    out.push([groupX(S - 1, S), yOf(lastTop), 0, 0.95, span + 0.95]);
    return out;
  }, [S, P, span, lastTop]);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    strips.forEach(([x, y, z, sx, sz], i) => {
      tmpM.compose(tmpV.set(x, y, z), tmpQ.identity(), tmpS.set(sx, 1, sz));
      strip.setMatrixAt(i, tmpM);
    });
    strip.instanceMatrix.needsUpdate = true;
  }, [strips]);
  const x0 = groupX(0, S);
  const xn = groupX(S - 1, S);
  return (
    <group>
      <instancedMesh ref={stripRef} args={[geo, mat, strips.length]} frustumCulled={false} />
      <mesh position={[x0 - 2.4, -0.12, 0]} material={leadMat}><boxGeometry args={[2.6, 0.24, 0.5]} /></mesh>
      <mesh position={[xn + 2.4, lastTop ? CELL_H + 0.3 : -0.12, 0]} material={leadMat}><boxGeometry args={[2.6, 0.24, 0.5]} /></mesh>
    </group>
  );
}

/* --------------------------------------------------------------- particles */

function Particles({ view, S, P, reducedMotion }: { view: PackView; S: number; P: number; reducedMotion: boolean }) {
  const ref = useRef<THREE.InstancedMesh>(null);
  const lanes = useMemo(() => Array.from({ length: P }, (_, p) => samplePath(currentPath(S, cellZ(p, P)))), [S, P]);
  const count = PARTICLES_PER_LANE * P;
  // evenly spaced, so a still frame shows two continuous streams (one per parallel lane)
  const phase = useRef(new Float32Array(count).map((_, i) => (i % PARTICLES_PER_LANE) / PARTICLES_PER_LANE + (Math.floor(i / PARTICLES_PER_LANE) * 0.5) / PARTICLES_PER_LANE));
  const geo = useDisposable(() => new THREE.SphereGeometry(0.12, 8, 6), []);
  const mat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }), []);
  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge');
  const dir = view.flow === 'charge' ? -1 : 1;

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

  return <instancedMesh ref={ref} args={[geo, mat, count]} frustumCulled={false} renderOrder={10} />;
}

/* --------------------------------------------------------- probes, heatsink */

function Pulse({ position, level, reducedMotion, radius = 1.2 }: { position: [number, number, number]; level: AlertLevel; reducedMotion: boolean; radius?: number }) {
  const ref = useRef<THREE.Mesh>(null);
  const mat = useDisposable(() => new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, toneMapped: false }), []);
  const geo = useDisposable(() => new THREE.TorusGeometry(radius, 0.07, 8, 56).rotateX(Math.PI / 2), [radius]);
  mat.color.set(level === 'critical' ? '#ff6a5a' : '#ffb547');
  useFrame(({ clock }) => {
    if (!ref.current) return;
    if (reducedMotion) {
      ref.current.scale.setScalar(1.25);
      mat.opacity = 0.85;
      return;
    }
    const t = (clock.elapsedTime % 1.6) / 1.6;
    ref.current.scale.setScalar(0.85 + t * 0.9);
    mat.opacity = (1 - t) * 0.95;
  });
  return <mesh ref={ref} position={position} geometry={geo} material={mat} />;
}

function ProbePuck({ position, heat }: { position: [number, number, number]; heat: number | null }) {
  const mat = useDisposable(() => new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.3, toneMapped: false }), []);
  const col = heatColor(heat);
  mat.color.set(col);
  mat.emissive.set(col);
  mat.emissiveIntensity = heat === null ? 0 : 0.25 + Math.min(1.5, heat) * 0.5;
  return (
    <mesh position={position} material={mat}>
      <cylinderGeometry args={[0.38, 0.38, 0.34, 20]} />
    </mesh>
  );
}

function Heatsink({ position, heat }: { position: [number, number, number]; heat: number | null }) {
  const finRef = useRef<THREE.InstancedMesh>(null);
  const fins = 7;
  const finGeo = useDisposable(() => new THREE.BoxGeometry(0.1, 2.0, 2.0), []);
  const mat = useDisposable(() => new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.75, toneMapped: false }), []);
  const col = heatColor(heat);
  mat.color.set('#55605b');
  mat.emissive.set(col);
  mat.emissiveIntensity = heat === null ? 0 : Math.max(0, heat - 0.4) * 0.6;
  useLayoutEffect(() => {
    const fin = finRef.current;
    if (!fin) return;
    for (let i = 0; i < fins; i++) {
      tmpM.makeTranslation((i - (fins - 1) / 2) * 0.3, 1.0, 0);
      fin.setMatrixAt(i, tmpM);
    }
    fin.instanceMatrix.needsUpdate = true;
  }, []);
  return (
    <group position={position}>
      <mesh position={[0, 0.1, 0]} material={mat}>
        <boxGeometry args={[2.3, 0.2, 2.2]} />
      </mesh>
      <instancedMesh ref={finRef} args={[finGeo, mat, fins]} frustumCulled={false} />
    </group>
  );
}

/* ----------------------------------------------------------- camera / frames */

/** Narrow viewports (phones) need the camera further back to keep the whole pack in frame. */
function homeCamera(aspect: number): THREE.Vector3 {
  const k = Math.min(1.9, Math.max(1, 1.62 / Math.max(0.3, aspect)));
  return HOME_TARGET.clone().add(HOME_CAMERA.clone().sub(HOME_TARGET).multiplyScalar(k));
}

function CameraRig({ focus, S, controls }: { focus: number | null; S: number; controls: React.RefObject<OrbitControlsImpl> }) {
  const { camera, size } = useThree();
  const aspect = size.width / Math.max(1, size.height);
  const goal = useRef({ target: HOME_TARGET.clone(), camera: homeCamera(aspect), active: true });
  useEffect(() => {
    if (focus === null) {
      goal.current = { target: HOME_TARGET.clone(), camera: homeCamera(aspect), active: true };
    } else {
      const x = groupX(focus, S);
      const target = new THREE.Vector3(x, 3.6, 0);
      const k = Math.min(1.6, Math.max(1, 1.4 / Math.max(0.3, aspect)));
      goal.current = { target, camera: target.clone().add(new THREE.Vector3(8.5, 6.5, 14).multiplyScalar(k)), active: true };
    }
    invalidate();
  }, [focus, S, aspect]);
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
  const { view, seriesCount: S, parallelCount: P, hover, focus, onHover, onFocus, reducedMotion, controls } = props;
  const floor = useDisposable(floorTexture, []);
  const idleSince = useRef(performance.now());
  const flowCol = view.live ? FLOW_COLOR[view.flow] : FLOW_COLOR.none;
  const heatsinkX = groupX(S - 1, S) + 5.6;
  const xn = groupX(S - 1, S);
  const lastTop = !busbarOnTop(S - 2);

  const pulses: { key: string; pos: [number, number, number]; level: AlertLevel; r?: number }[] = [];
  view.groups.forEach((g, k) => {
    if (g.alert !== 'none') pulses.push({ key: g.id, pos: [groupX(k, S), CELL_H + 0.6, 0], level: g.alert, r: 2.4 });
  });
  const cellProbes = view.probes.filter((p) => p.role === 'CELL');
  const probePos = (id: string): [number, number, number] | null => {
    const k = view.groups.findIndex((g) => g.probe?.id === id);
    if (k < 0) return null;
    const ks = view.groups.filter((g) => g.probe?.id === id).map((g) => g.index);
    const x = ks.reduce((a, i) => a + groupX(i, S), 0) / ks.length;
    return [x, CELL_H + 0.6, 0];
  };
  cellProbes.forEach((p) => {
    const pos = probePos(p.id);
    if (pos && p.alert !== 'none') pulses.push({ key: p.id, pos: [pos[0], pos[1] + 0.2, pos[2]], level: p.alert, r: 0.9 });
  });
  if (view.heatsink && view.heatsink.alert !== 'none') pulses.push({ key: 'hs', pos: [heatsinkX, 0.2, 0], level: view.heatsink.alert, r: 2.2 });

  const moving = view.live && (view.flow === 'discharge' || view.flow === 'charge') && !reducedMotion;
  const orbit = view.live && !reducedMotion && focus === null;
  const running = props.active && (moving || orbit || (pulses.length > 0 && !reducedMotion));

  useEffect(() => {
    invalidate();
  }, [view, hover, focus]);

  const tooltipGroup = hover ?? focus;
  const tg = tooltipGroup !== null ? view.groups[tooltipGroup] : null;

  return (
    <>
      <color attach="background" args={['#07090a']} />
      <fog attach="fog" args={['#07090a', 26, 52]} />
      <ambientLight intensity={0.45} />
      <directionalLight position={[8, 14, 10]} intensity={1.15} />
      <directionalLight position={[-10, 6, -8]} intensity={0.35} color="#4fd8e8" />
      <pointLight position={[0, 3.6, 0]} color={flowCol} intensity={view.live ? 14 + view.magnitude * 50 : 0} distance={16} decay={2} />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.32, 0]}>
        <planeGeometry args={[46, 46]} />
        <meshBasicMaterial map={floor} transparent depthWrite={false} />
      </mesh>

      <Cells view={view} S={S} P={P} hover={hover} focus={focus} onHover={onHover} onFocus={onFocus} />
      <Busbars S={S} P={P} />
      <Particles view={view} S={S} P={P} reducedMotion={reducedMotion} />

      {cellProbes.map((p) => {
        const pos = probePos(p.id);
        return pos ? <ProbePuck key={p.id} position={pos} heat={p.heat} /> : null;
      })}
      {view.heatsink && <Heatsink position={[heatsinkX, -0.25, 0]} heat={view.heatsink.heat} />}
      {/* lead from the pack to the load bank */}
      <mesh position={[(xn + 3.8 + heatsinkX - 1.4) / 2, lastTop ? CELL_H + 0.3 : -0.12, 0]}>
        <boxGeometry args={[Math.max(0.1, heatsinkX - 1.4 - (xn + 3.8)), 0.16, 0.3]} />
        <meshStandardMaterial color="#1e2627" />
      </mesh>

      {pulses.map((p) => (
        <Pulse key={p.key} position={p.pos} level={p.level} reducedMotion={reducedMotion} radius={p.r} />
      ))}

      {/* group labels on the plinth */}
      {view.groups.map((g, k) => (
        <Html key={g.id} position={[groupX(k, S), -0.3, (P / 2) * PARALLEL_PITCH + 1.2]} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
          <div className="o-pack3d__tag" data-active={tooltipGroup === k || undefined} data-alert={g.alert !== 'none' ? g.alert : undefined}>
            <b>{g.id}</b>
            <span>{fmt(g.voltage.value, 'V', 3)}</span>
          </div>
        </Html>
      ))}
      {view.heatsink && (
        <Html position={[heatsinkX, 2.8, 0]} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
          <div className="o-pack3d__tag o-pack3d__tag--probe" data-alert={view.heatsink.alert !== 'none' ? view.heatsink.alert : undefined}>
            <b>{view.heatsink.id}</b>
            <span>{fmt(view.heatsink.value, '°C', 1)}</span>
          </div>
        </Html>
      )}
      {cellProbes.map((p) => {
        const pos = probePos(p.id);
        return pos ? (
          <Html key={`l${p.id}`} position={[pos[0], pos[1] + 1.1, pos[2]]} center zIndexRange={[2, 0]} style={{ pointerEvents: 'none' }}>
            <div className="o-pack3d__tag o-pack3d__tag--probe" data-alert={p.alert !== 'none' ? p.alert : undefined}>
              <b>{p.id}</b>
              <span>{fmt(p.value, '°C', 1)}</span>
            </div>
          </Html>
        ) : null;
      })}
      {tg && (
        <Html position={[groupX(tg.index, S), CELL_H + 2.6, 0]} center zIndexRange={[3, 0]} style={{ pointerEvents: 'none' }}>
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
        target={HOME_TARGET}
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
      <CameraRig focus={focus} S={S} controls={controls} />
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
      camera={{ position: HOME_CAMERA.toArray(), fov: 30, near: 0.5, far: 120 }}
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
