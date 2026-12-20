/**
 * Local AI opponents of a mod car (src/lib/sim/visual-fx.ts): the player's mod body and skins, not the built-in base
 * vehicle model. A mod car's simulation reports the base vehicle model id (`modSimProfile` / `F12026CarSim.vehicleId`),
 * so its local AI field peers used to build stock `PORTED_ONLY` rigs (a grey placeholder where the hosted GLB is not
 * present). These checks cover:
 *   - a local AI peer of the player's mod car builds and loads the mod's `modelUrl`, replaces the placeholder, and
 *     keeps the body as the base vehicle's rig;
 *   - remote players and room bots (`isAiPeer: false` / `bot: true`) still use the built-in base model;
 *   - a mod prewarm keys its pool by the mod car id, and stock peers do not take its rigs;
 *   - changing the local car rebuilds an opponent rig when the mod body changes.
 *
 *   npx tsx scripts/verify/verify-mod-opponents.ts
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { validateModManifest } from '../../src/lib/mods/mod-manifest';
import { modDefinitions, registerModContent } from '../../src/lib/mods/mod-content';
import { carById, type CarDefinition } from '../../src/lib/cars/car-registry';
import { SimVisualFxManager } from '../../src/lib/sim/visual-fx';
import type { InterpolatedPeerState } from '../../src/lib/sim/multiplayer-sync';

let failed = 0;
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(86)} ${detail}`);
  if (!ok) failed++;
};

type SimCarRig = NonNullable<ReturnType<SimVisualFxManager['getOpponentRig']>>;
interface Inside {
  pool: Map<string, SimCarRig[]>;
  prewarmBuilds: Map<SimCarRig, { vehicle?: string; ghost: boolean; local: CarDefinition | null }>;
  opponentCars: Map<string, { rig: SimCarRig; lookKey: string; vehicle?: string }>;
  createOpponentRig(peer: InterpolatedPeerState): SimCarRig;
}

/** A minimal ported-car scene, enough for ported-car-model.ts to build a body and wheels */
function makeSyntheticPortedScene(tag: string): THREE.Group {
  const scene = new THREE.Group();
  const car = new THREE.Group();
  car.name = 'CAR';
  car.userData = {
    wheelCentres: {
      WHEEL_LF: [0.8, 0.35, 1.4],
      WHEEL_RF: [-0.8, 0.35, 1.4],
      WHEEL_LR: [0.8, 0.35, -1.4],
      WHEEL_RR: [-0.8, 0.35, -1.4],
    },
    tyreRadius: { LF: 0.35, RF: 0.35, LR: 0.35, RR: 0.35 },
    tyreHalfWidth: { LF: 0.15, RF: 0.15, LR: 0.15, RR: 0.15 },
    cameras: { cockpit: { pos: [0, 0.9, 0.1], pitchDeg: -4, fov: 58 } },
  };
  scene.add(car);

  const body = new THREE.Group();
  body.name = 'BODY';
  const bodyMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1.6, 0.6, 4.0),
    new THREE.MeshStandardMaterial({ name: `BODY_PAINT ${tag}` })
  );
  bodyMesh.name = `BODY_SHELL_${tag}`;
  body.add(bodyMesh);
  const steer = new THREE.Group();
  steer.name = 'STEER';
  steer.add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.1), new THREE.MeshStandardMaterial({ name: 'STEER_MAT' })));
  body.add(steer);
  car.add(body);

  for (const [name, pos] of Object.entries(car.userData.wheelCentres as Record<string, [number, number, number]>)) {
    const wheel = new THREE.Group();
    wheel.name = name;
    wheel.position.set(...pos);
    const tyreGeo = new THREE.CylinderGeometry(0.35, 0.35, 0.25, 16);
    tyreGeo.rotateZ(Math.PI / 2);
    const tyre = new THREE.Mesh(tyreGeo, new THREE.MeshStandardMaterial({ name: `${name}_TYRE_MAT` }));
    tyre.name = `${name}_TYRE`;
    wheel.add(tyre);
    car.add(wheel);
  }
  return scene;
}

function bodyModel(rig: SimCarRig): string | null {
  const body = rig.root.getObjectByName('PORTED_BODY');
  if (!body) return null;
  let found: string | null = null;
  body.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || found) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const match = /^BODY_PAINT (.+)$/.exec(m?.name ?? '');
      if (match) found = match[1];
    }
  });
  return found;
}

function hasPortedBody(rig: SimCarRig, modelUrl?: string): boolean {
  const model = bodyModel(rig);
  return model !== null && (!modelUrl || model === modelUrl);
}

function hasPlaceholder(rig: SimCarRig): boolean {
  let found = false;
  rig.root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (mats.some((m) => m?.name === 'lc-car-placeholder')) found = true;
  });
  return found;
}

const peer = (over: Partial<InterpolatedPeerState> = {}): InterpolatedPeerState => ({
  peerId: 'ai_KIG',
  driverCode: 'KIG',
  teamColorHex: '#ff8000',
  vehicle: 'amg-gt3',
  position: new THREE.Vector3(0, 0, 20),
  quaternion: new THREE.Quaternion(),
  linearVelocity: new THREE.Vector3(),
  steerAngle: 0,
  wheelRPMs: [600, 600, 600, 600],
  throttle: 1,
  brake: 0,
  trackS: 20,
  speedKmh: 120,
  isAiPeer: true,
  ...over,
});

const wheels = (() => {
  const wheel = (x: number, z: number) => ({
    worldPos: new THREE.Vector3(x, 0.33, z),
    zRoad: 0,
    fzN: 4000,
    spinVel: 0,
    combinedSlipNorm: 0,
    slideSpeedMs: 0,
    lockShare: 0,
    surfaceType: 'asphalt',
  });
  return [wheel(-0.8, 1.5), wheel(0.8, 1.5), wheel(-0.8, -1.5), wheel(0.8, -1.5)];
})();

const manifestRaw = {
  format: 1,
  id: 'jdoe.test-pack',
  name: 'Test pack',
  version: '1.0.0',
  credit: { author: 'J. Doe', license: 'CC BY 4.0' },
  cars: [
    {
      id: 'gt-x',
      title: 'GT X',
      sub: 'A test GT',
      badge: 'GT X',
      classId: 'gt3',
      year: 2024,
      physics: 'amg-gt3',
      model: 'cars/gt-x/gt-x.glb',
      skins: [
        { id: 'base', name: 'Factory', swatch: ['#111111', '#222222'] },
        { id: 'red', name: 'Red', swatch: ['#ff0000', '#000000'] },
      ],
      sound: { car: 'amg-gt3' },
    },
  ],
};
async function main() {
const validated = validateModManifest(manifestRaw, modDefinitions());
if (!validated.ok) {
  console.error('test manifest invalid', validated.errors);
  process.exit(1);
}
const origin = {
  packageId: validated.manifest.id,
  packageName: validated.manifest.name,
  version: validated.manifest.version,
  hash: 'f'.repeat(64),
};
registerModContent([{ manifest: validated.manifest, origin }]);
const modCar = carById('mod:jdoe.test-pack/gt-x' as never);
const modModelUrl = modCar.modelUrl!;
const stockAmgUrl = '/cars/amg-gt3-evo/model/amg-gt3-evo.glb';
const stockBmwUrl = '/cars/bmw-m6-gt3/model/bmw-m6-gt3.glb';

const previousDocument = (globalThis as { document?: unknown }).document;
const previousProgressEvent = (globalThis as { ProgressEvent?: unknown }).ProgressEvent;
const previousWindow = (globalThis as { window?: unknown }).window;
const previousLoadAsync = GLTFLoader.prototype.loadAsync;
const loaded: string[] = [];
const requested: string[] = [];
if (previousProgressEvent === undefined) {
  (globalThis as { ProgressEvent?: unknown }).ProgressEvent = class ProgressEvent {
    type: string;
    lengthComputable = false;
    loaded = 0;
    total = 0;
    constructor(type: string, init?: { lengthComputable?: boolean; loaded?: number; total?: number }) {
      this.type = type;
      this.lengthComputable = init?.lengthComputable ?? false;
      this.loaded = init?.loaded ?? 0;
      this.total = init?.total ?? 0;
    }
  };
}

(globalThis as { document?: unknown }).document = {
  referrer: '',
  createElement: (tag: string) => {
    if (tag !== 'canvas') return { addEventListener: () => {}, removeEventListener: () => {}, src: '' };
    const ctx: Record<string, unknown> = {
      save: () => {}, restore: () => {}, translate: () => {}, rotate: () => {}, scale: () => {},
      beginPath: () => {}, closePath: () => {}, moveTo: () => {}, lineTo: () => {}, arc: () => {}, arcTo: () => {}, ellipse: () => {}, rect: () => {}, roundRect: () => {}, clip: () => {},
      fill: () => {}, stroke: () => {}, fillRect: () => {}, strokeRect: () => {}, clearRect: () => {}, setTransform: () => {}, resetTransform: () => {}, transform: () => {},
      fillText: () => {}, strokeText: () => {}, measureText: () => ({ width: 10 }), setLineDash: () => {}, getLineDash: () => [], createPattern: () => ({}),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      createLinearGradient: () => ({ addColorStop: () => {} }),
      drawImage: () => {},
      fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
    };
    return { width: 0, height: 0, getContext: () => ctx };
  },
  createElementNS: (_ns: string, tag: string) => ({ addEventListener: () => {}, removeEventListener: () => {}, src: '', tag }),
};
(globalThis as { window?: unknown }).window = {
  location: { search: '', href: 'http://localhost/' },
  innerWidth: 1280,
  innerHeight: 720,
  devicePixelRatio: 1,
  matchMedia: () => ({ matches: false }),
  sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
GLTFLoader.prototype.loadAsync = async function (url: string) {
  requested.push(url);
  if (!loaded.includes(url)) loaded.push(url);
  return { scene: makeSyntheticPortedScene(url), animations: [] } as never;
};
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

const fxList: SimVisualFxManager[] = [];
try {
  // 1. Local AI peer of the player's mod car loads the mod GLB and replaces the placeholder
  {
    const fx = new SimVisualFxManager();
    fxList.push(fx);
    fx.setLocalCar(modCar);
    const inside = fx as unknown as Inside;
    const rig = inside.createOpponentRig(peer());
    await settle();
    check('local mod AI peer loads the mod modelUrl', loaded.includes(modModelUrl), loaded.join(', '));
    check('local mod AI peer does not load the stock AMG body', !loaded.includes(stockAmgUrl));
    check('local mod AI peer attaches the mod body', hasPortedBody(rig, modModelUrl), bodyModel(rig) ?? 'none');
    check('local mod AI peer removes the grey placeholder', !hasPlaceholder(rig));
  }

  // 2. Remote players and room bots keep the built-in base model
  {
    const fx = new SimVisualFxManager();
    fxList.push(fx);
    fx.setLocalCar(modCar);
    const inside = fx as unknown as Inside;
    loaded.length = 0;
    requested.length = 0;
    const remoteRig = inside.createOpponentRig(peer({ peerId: 'remote_1', isAiPeer: false }));
    await settle();
    check('a remote player uses the stock base body, not the local mod body', requested.includes(stockAmgUrl) && !requested.includes(modModelUrl), requested.join(', '));
    check('a remote player body attaches and its placeholder is removed', hasPortedBody(remoteRig, stockAmgUrl) && !hasPlaceholder(remoteRig), bodyModel(remoteRig) ?? 'none');

    loaded.length = 0;
    requested.length = 0;
    const botRig = inside.createOpponentRig(peer({ peerId: 'bot_1', isAiPeer: true, bot: true }));
    await settle();
    check('a room bot uses the stock base body, not the local mod body', hasPortedBody(botRig, stockAmgUrl) && !requested.includes(modModelUrl), requested.join(', '));
    check('a room bot body attaches and its placeholder is removed', hasPortedBody(botRig, stockAmgUrl) && !hasPlaceholder(botRig), bodyModel(botRig) ?? 'none');
  }

  // 3. A local AI peer reporting another vehicle model is not given this mod body
  {
    const fx = new SimVisualFxManager();
    fxList.push(fx);
    fx.setLocalCar(modCar);
    const inside = fx as unknown as Inside;
    loaded.length = 0;
    requested.length = 0;
    const otherRig = inside.createOpponentRig(peer({ peerId: 'ai_MUS', driverCode: 'MUS', vehicle: 'bmw-m6-gt3' }));
    await settle();
    check('a local AI peer on another base vehicle loads that stock body', hasPortedBody(otherRig, stockBmwUrl) && !requested.includes(modModelUrl), requested.join(', '));
    check('... and not the mod body', hasPortedBody(otherRig, stockBmwUrl) && !hasPlaceholder(otherRig), bodyModel(otherRig) ?? 'none');
  }

  // 4. Prewarm keys the mod body by the mod car id; stock peers do not take its rigs
  {
    const fx = new SimVisualFxManager();
    fxList.push(fx);
    fx.setLocalCar(modCar);
    const inside = fx as unknown as Inside;
    loaded.length = 0;
    await fx.prewarm('amg-gt3');
    await settle();
    const solid = inside.pool.get(modCar.id) ?? [];
    const ghost = inside.pool.get(`${modCar.id}:ghost`) ?? [];
    check('mod prewarm builds 5 solid rigs and 1 ghost under the mod car key', solid.length === 5 && ghost.length === 1, `${solid.length}+${ghost.length}`);
    check('mod prewarm does not populate the stock AMG pool key', !inside.pool.has('amg-gt3'));
    check('mod prewarm rigs load the mod body', [...solid, ...ghost].every((r) => hasPortedBody(r, modModelUrl) && !hasPlaceholder(r)));
    check('mod prewarm keeps the mod body on every built rig', [...solid, ...ghost].every((r) => inside.prewarmBuilds.get(r)?.local === modCar));

    // A remote player must not pop a mod rig from the pool
    loaded.length = 0;
    requested.length = 0;
    const remote = inside.createOpponentRig(peer({ peerId: 'remote_2', isAiPeer: false }));
    await settle();
    check('stock peer does not take a pooled mod rig', hasPortedBody(remote, stockAmgUrl) && !requested.includes(modModelUrl) && (inside.pool.get(modCar.id)?.length ?? 0) === 5, `requested=${requested.join(',')} pool=${inside.pool.get(modCar.id)?.length} body=${bodyModel(remote)}`);

    // A local AI peer takes a mod rig from the pool without loading the model again
    loaded.length = 0;
    requested.length = 0;
    const local = inside.createOpponentRig(peer({ peerId: 'ai_NYA', driverCode: 'NYA' }));
    check('local mod AI peer takes a pooled mod rig', requested.length === 0 && (inside.pool.get(modCar.id)?.length ?? 0) === 4 && hasPortedBody(local), `${requested.length} loads, left ${inside.pool.get(modCar.id)?.length}`);

    // Switching away from the mod car prewarms the stock key again
    fx.setLocalCar(null);
    await fx.prewarm('amg-gt3');
    await settle();
    check('switching to a stock car prewarms the stock AMG pool key', (inside.pool.get('amg-gt3')?.length ?? 0) === 5 && (inside.pool.get('amg-gt3:ghost')?.length ?? 0) === 1);
  }

  // 5. Switching the local car rebuilds an opponent rig when the mod body changes
  {
    const fx = new SimVisualFxManager();
    fxList.push(fx);
    fx.setLocalCar(modCar);
    const inside = fx as unknown as Inside;
    const p = peer({ peerId: 'ai_KIG' });
    const q = new THREE.Quaternion();
    loaded.length = 0;
    requested.length = 0;
    fx.update(1 / 60, q, 30, wheels as never, [p], true);
    await settle();
    const first = inside.opponentCars.get(p.peerId);
    check('first frame builds a mod opponent entry', !!first && first.lookKey === modCar.id && hasPortedBody(first.rig, modModelUrl) && !hasPlaceholder(first.rig));
    const firstRoot = first?.rig.root;

    fx.setLocalCar(null);
    loaded.length = 0;
    requested.length = 0;
    fx.update(1 / 60, q, 30, wheels as never, [p], true);
    await settle();
    const second = inside.opponentCars.get(p.peerId);
    check('switching local car rebuilds the opponent rig with the stock body', !!second && second.lookKey === 'stock:amg-gt3' && second.rig.root !== firstRoot && hasPortedBody(second.rig, stockAmgUrl) && !requested.includes(modModelUrl), `requested=${requested.join(',')} look=${second?.lookKey} body=${second ? bodyModel(second.rig) : null}`);
    check('the rebuilt rig attaches a stock body', !!second && hasPortedBody(second.rig, stockAmgUrl) && !hasPlaceholder(second.rig));
    check('the old rig is removed from the effects group', !firstRoot || firstRoot.parent === null);
  }
} finally {
  for (const fx of fxList) fx.dispose();
  registerModContent([]);
  GLTFLoader.prototype.loadAsync = previousLoadAsync;
  if (previousDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = previousDocument;
  if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = previousWindow;
  if (previousProgressEvent === undefined) delete (globalThis as { ProgressEvent?: unknown }).ProgressEvent;
  else (globalThis as { ProgressEvent?: unknown }).ProgressEvent = previousProgressEvent;
}

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll mod opponent rendering checks passed');
}

void main();
