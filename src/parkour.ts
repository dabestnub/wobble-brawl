import * as THREE from 'three';
import {
  FIXED_DT,
  GROUPS_ARENA,
  PhysicsContext,
  RAPIER,
} from './physics';
import type { RagdollCharacter } from './ragdoll';

export interface ParkourWaypoint {
  x: number;
  y: number;
  z: number;
  /** Optional jump suggestion when entering this waypoint radius */
  jumpNear?: boolean;
  /** Radius to advance to next waypoint */
  radius: number;
  /** Explicit lane center X options (prevents bots steering into gaps between split platforms!) */
  lanes?: number[];
  /** Optional spread so bots don't walk single-file on wide decks */
  spreadX?: number;
}

export interface ParkourRacerState {
  id: string;
  name: string;
  color: number;
  isPlayer: boolean;
  checkpointIdx: number;
  waypointIdx: number;
  progress: number; // 0..1 along course
  finished: boolean;
  finishTime: number | null;
  place: number | null;
  rank: number; // 1..N live rank
  bounceCooldown: number;
  respawnFreeze: number;
}

interface CheckpointDef {
  index: number;
  spawn: { x: number; y: number; z: number; yaw: number };
  pos: THREE.Vector3;
  halfW: number;
  halfD: number;
  topY: number;
  pillarMatL: THREE.MeshStandardMaterial;
  pillarMatR: THREE.MeshStandardMaterial;
  bannerMat: THREE.MeshStandardMaterial;
  playerReached: boolean;
}

interface MovingPlatform {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  baseX: number;
  baseY: number;
  baseZ: number;
  ampX: number;
  ampY: number;
  speed: number;
  phase: number;
}

interface SweeperBeam {
  body: RAPIER.RigidBody;
  mesh: THREE.Group;
  cx: number;
  cy: number;
  cz: number;
  speed: number;
  angle: number;
}

interface SwingingHammer {
  body: RAPIER.RigidBody;
  pivot: THREE.Group;
  anchorX: number;
  anchorY: number;
  anchorZ: number;
  armLen: number;
  maxAngle: number;
  speed: number;
  phase: number;
}

interface PushWall {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  baseX: number;
  cy: number;
  cz: number;
  dir: number; // +1 pushes from left (-X), -1 pushes from right (+X)
  travel: number;
  speed: number;
  phase: number;
}

interface BouncePad {
  x: number;
  topY: number;
  z: number;
  halfW: number;
  halfD: number;
  launchVx: number;
  launchVy: number;
  launchVz: number;
  mesh: THREE.Mesh;
  pulseTimer: number;
}

interface ConfettiPiece {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  age: number;
  maxAge: number;
}

export interface ParkourCallbacks {
  onCheckpoint?: (racer: RagdollCharacter, index: number, total: number) => void;
  onBounce?: (racer: RagdollCharacter, pos: THREE.Vector3) => void;
  onFinish?: (racer: RagdollCharacter, timeSec: number, place: number, isNewBest: boolean) => void;
  onFallReset?: (racer: RagdollCharacter) => void;
}

export interface ParkourStateSnapshot {
  elapsed: number;
  bestTime: number | null;
  playerCheckpoint: number;
  totalCheckpoints: number;
  playerFinished: boolean;
  playerRank: number;
  racers: ParkourRacerState[];
}

const BEST_TIME_KEY = 'wobble_brawl_parkour_best_v2';
const FINISH_Z = -148.5;

export class ParkourCourse {
  public readonly root = new THREE.Group();
  public readonly finishZ = FINISH_Z;

  /** Staggered starting grid slots for up to 3+ racers */
  public readonly startSpawns: Array<{ x: number; y: number; z: number; yaw: number }> = [
    { x: 0, y: 0.25, z: 0.6, yaw: 0 },
    { x: -2.4, y: 0.25, z: 0.6, yaw: 0 },
    { x: 2.4, y: 0.25, z: 0.6, yaw: 0 },
  ];

  public readonly waypoints: ParkourWaypoint[] = [
    // Stage 1: Branching stepping stones (bots pick exact stone centers!)
    { x: 0, y: 0.25, z: -5.4, jumpNear: true, radius: 1.5, lanes: [-2.2, 2.2] },
    { x: 0, y: 0.55, z: -9.7, jumpNear: true, radius: 1.5, lanes: [-1.85, 1.85] },
    { x: 0, y: 0.85, z: -14.0, jumpNear: true, radius: 1.5, lanes: [-1.95, 1.95] },
    // Stage 2: Hammer bridge (entry jump lands cleanly on bridge deck)
    { x: 0, y: 1.0, z: -18.2, jumpNear: true, radius: 2.0, spreadX: 1.1 },
    { x: 0, y: 1.0, z: -23.0, radius: 2.2, spreadX: 1.1 },
    { x: 0, y: 1.0, z: -27.5, radius: 2.2, spreadX: 1.0 },
    // CP1
    { x: 0, y: 1.0, z: -31.5, radius: 2.6, spreadX: 0.9 },
    // Stage 3: Triple moving shuttles
    { x: 0, y: 1.0, z: -36.5, jumpNear: true, radius: 2.2, spreadX: 0.4 },
    { x: 0, y: 1.25, z: -41.4, jumpNear: true, radius: 2.2, spreadX: 0.4 },
    { x: 0, y: 1.2, z: -46.2, jumpNear: true, radius: 2.2, spreadX: 0.4 },
    // CP2
    { x: 0, y: 1.2, z: -50.8, radius: 2.6, spreadX: 0.9 },
    // Stage 4: Crusher push-wall bridge
    { x: 0, y: 1.2, z: -56.2, radius: 2.2, spreadX: 0.8 },
    { x: 0, y: 1.2, z: -61.8, radius: 2.2, spreadX: 0.8 },
    { x: 0, y: 1.2, z: -65.5, radius: 2.2, spreadX: 0.8 },
    // Stage 5: Split balance beams (explicit lane centers: left, center, right!)
    { x: 0, y: 1.2, z: -70.6, jumpNear: true, radius: 1.9, lanes: [-2.3, 0, 2.3] },
    { x: 0, y: 1.2, z: -76.5, radius: 1.9, lanes: [-2.05, 0, 2.05] },
    // CP3
    { x: 0, y: 1.2, z: -83.8, radius: 2.6, spreadX: 0.9 },
    // Stage 6: Dual counter-rotating cross sweeper rings
    { x: 0, y: 1.2, z: -91.5, jumpNear: true, radius: 2.8, spreadX: 1.1 },
    { x: 0, y: 1.2, z: -100.2, jumpNear: true, radius: 2.8, spreadX: 1.1 },
    // CP4
    { x: 0, y: 1.2, z: -107.2, radius: 2.6, spreadX: 0.8 },
    // Stage 7: Zig-zag rising bounce tower (safe landing pad -> step onto spring pad!)
    { x: 0, y: 1.2, z: -112.0, radius: 1.7 },
    { x: -3.4, y: 3.2, z: -120.4, radius: 1.8 },
    { x: 3.2, y: 5.0, z: -127.6, radius: 1.8 },
    { x: 0, y: 6.4, z: -134.8, radius: 2.8, spreadX: 1.0 },
    // Stage 8: Final step-up + summit sweeper -> Finish Plaza!
    { x: 0, y: 6.4, z: -141.5, jumpNear: true, radius: 2.4, spreadX: 1.1 },
    { x: 0, y: 6.4, z: FINISH_Z, radius: 2.8, spreadX: 1.0 },
  ];

  private readonly physics: PhysicsContext;
  private readonly callbacks: ParkourCallbacks;
  private readonly bodies: RAPIER.RigidBody[] = [];
  private readonly checkpoints: CheckpointDef[] = [];
  private readonly movingPlatforms: MovingPlatform[] = [];
  private readonly sweepers: SweeperBeam[] = [];
  private readonly hammers: SwingingHammer[] = [];
  private readonly pushWalls: PushWall[] = [];
  private readonly bouncePads: BouncePad[] = [];
  private readonly clouds: Array<{ group: THREE.Group; speed: number; wrapX: number }> = [];
  private readonly confetti: ConfettiPiece[] = [];
  private readonly racers = new Map<string, ParkourRacerState>();
  private finishTrophyRing!: THREE.Mesh;

  private active = false;
  private elapsed = 0;
  private simTime = 0;
  private bestTime: number | null = null;
  private finishOrderCount = 0;

  private readonly finishPos = new THREE.Vector3(0, 6.4, FINISH_Z);
  private readonly finishHalfW = 4.2;
  private readonly finishHalfD = 2.4;

  private readonly confettiGeo = new THREE.BoxGeometry(0.18, 0.06, 0.24);
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly zAxis = new THREE.Vector3(0, 0, 1);

  constructor(scene: THREE.Scene, physics: PhysicsContext, callbacks: ParkourCallbacks = {}) {
    this.physics = physics;
    this.callbacks = callbacks;

    try {
      const saved = localStorage.getItem(BEST_TIME_KEY);
      if (saved) {
        const n = Number(saved);
        if (Number.isFinite(n) && n > 2) this.bestTime = n;
      }
    } catch {
      this.bestTime = null;
    }

    this.buildCourse();
    this.buildClouds();
    scene.add(this.root);
    this.setActive(false);
  }

  public getStartSpawn(slot: number): { x: number; y: number; z: number; yaw: number } {
    return { ...this.startSpawns[slot % this.startSpawns.length] };
  }

  public registerRacers(characters: RagdollCharacter[]): void {
    this.racers.clear();
    for (const c of characters) {
      this.racers.set(c.id, {
        id: c.id,
        name: c.name,
        color: c.config.primaryColor,
        isPlayer: c.isPlayer,
        checkpointIdx: 0,
        waypointIdx: 0,
        progress: 0,
        finished: false,
        finishTime: null,
        place: null,
        rank: 1,
        bounceCooldown: 0,
        respawnFreeze: 0,
      });
    }
  }

  private createDeckTexture(accentHex: string, stripes = false): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    if (stripes) {
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = '#0f172a';
      const step = 32;
      for (let y = 0; y < size; y += step) {
        for (let x = 0; x < size; x += step) {
          if ((x / step + y / step) % 2 === 0) {
            ctx.fillRect(x, y, step, step);
          }
        }
      }
    } else {
      const tiles = 4;
      const t = size / tiles;
      for (let y = 0; y < tiles; y++) {
        for (let x = 0; x < tiles; x++) {
          ctx.fillStyle = (x + y) % 2 === 0 ? '#eef2f6' : '#dde3ec';
          ctx.fillRect(x * t, y * t, t, t);
        }
      }
      ctx.strokeStyle = accentHex;
      ctx.lineWidth = 18;
      ctx.strokeRect(9, 9, size - 18, size - 18);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  private addStaticSlab(
    x: number,
    topY: number,
    z: number,
    w: number,
    h: number,
    d: number,
    topColor: number | THREE.CanvasTexture,
    sideColor = 0x475569,
    grabbable = false,
  ): RAPIER.RigidBody {
    const centerY = topY - h / 2;
    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(x, centerY, z),
    );
    const col = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2)
        .setFriction(1.0)
        .setRestitution(0.05)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerBody(body, { kind: 'arena', grabbable });
    this.physics.registerCollider(col, { kind: 'arena' });
    this.bodies.push(body);

    const topMat =
      topColor instanceof THREE.CanvasTexture
        ? new THREE.MeshStandardMaterial({ map: topColor, roughness: 0.72 })
        : new THREE.MeshStandardMaterial({ color: topColor, roughness: 0.72, flatShading: true });
    const sideMat = new THREE.MeshStandardMaterial({ color: sideColor, roughness: 0.85, flatShading: true });
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      [sideMat, sideMat, topMat, sideMat, sideMat, sideMat],
    );
    mesh.position.set(x, centerY, z);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    this.root.add(mesh);
    return body;
  }

  private addOctagonDeck(
    x: number,
    topY: number,
    z: number,
    radius: number,
    h: number,
    topColor: number,
    sideColor = 0x334155,
  ): void {
    const centerY = topY - h / 2;
    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(x, centerY, z),
    );
    const col = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cylinder(h / 2, radius)
        .setFriction(1.0)
        .setRestitution(0.05)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerBody(body, { kind: 'arena', grabbable: false });
    this.physics.registerCollider(col, { kind: 'arena' });
    this.bodies.push(body);

    const topMat = new THREE.MeshStandardMaterial({ color: topColor, roughness: 0.65, flatShading: true });
    const sideMat = new THREE.MeshStandardMaterial({ color: sideColor, roughness: 0.85, flatShading: true });
    const mesh = new THREE.Mesh(
      new THREE.CylinderGeometry(radius, radius * 0.94, h, 8),
      [sideMat, topMat, sideMat],
    );
    mesh.position.set(x, centerY, z);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    this.root.add(mesh);
  }

  private addCheckpointArch(index: number, x: number, topY: number, z: number, halfW: number): void {
    const postGeo = new THREE.BoxGeometry(0.34, 3.0, 0.34);
    const pillarMatL = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6, flatShading: true });
    const pillarMatR = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.6, flatShading: true });
    const bannerMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      emissive: 0x000000,
      emissiveIntensity: 0,
      roughness: 0.45,
      flatShading: true,
    });

    const postL = new THREE.Mesh(postGeo, pillarMatL);
    postL.position.set(x - halfW + 0.35, topY + 1.5, z);
    postL.castShadow = true;
    this.root.add(postL);

    const postR = new THREE.Mesh(postGeo, pillarMatR);
    postR.position.set(x + halfW - 0.35, topY + 1.5, z);
    postR.castShadow = true;
    this.root.add(postR);

    const bar = new THREE.Mesh(new THREE.BoxGeometry(halfW * 2 - 0.5, 0.4, 0.3), bannerMat);
    bar.position.set(x, topY + 2.95, z);
    bar.castShadow = true;
    this.root.add(bar);

    this.checkpoints.push({
      index,
      spawn: { x, y: topY + 0.25, z, yaw: 0 },
      pos: new THREE.Vector3(x, topY, z),
      halfW,
      halfD: 2.3,
      topY,
      pillarMatL,
      pillarMatR,
      bannerMat,
      playerReached: false,
    });
  }

  private addMovingPlatform(
    baseX: number,
    topY: number,
    baseZ: number,
    w: number,
    d: number,
    ampX: number,
    ampY: number,
    speed: number,
    phase: number,
  ): void {
    const h = 0.7;
    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(baseX, topY - h / 2, baseZ),
    );
    const col = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2)
        .setFriction(1.2)
        .setRestitution(0.04)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerBody(body, { kind: 'arena', grabbable: false });
    this.physics.registerCollider(col, { kind: 'arena' });
    this.bodies.push(body);

    const topMat = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.55, flatShading: true });
    const sideMat = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.7, flatShading: true });
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      [sideMat, sideMat, topMat, sideMat, sideMat, sideMat],
    );
    mesh.position.set(baseX, topY - h / 2, baseZ);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    this.root.add(mesh);

    this.movingPlatforms.push({ body, mesh, baseX, baseY: topY - h / 2, baseZ, ampX, ampY, speed, phase });
  }

  private addCrossSweeper(cx: number, deckTopY: number, cz: number, length: number, speed: number, quad = false): void {
    const cy = deckTopY + 0.6;

    const hub = new THREE.Mesh(
      new THREE.CylinderGeometry(0.48, 0.62, 0.92, 10),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.6, flatShading: true }),
    );
    hub.position.set(cx, deckTopY + 0.46, cz);
    hub.castShadow = true;
    this.root.add(hub);

    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(cx, cy, cz),
    );
    const colA = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(length / 2, 0.24, 0.24)
        .setFriction(0.6)
        .setRestitution(0.55)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerCollider(colA, { kind: 'arena', noGroundSupport: true });

    if (quad) {
      const colB = this.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.24, 0.24, length / 2)
          .setFriction(0.6)
          .setRestitution(0.55)
          .setCollisionGroups(GROUPS_ARENA)
          .setSolverGroups(GROUPS_ARENA),
        body,
      );
      this.physics.registerCollider(colB, { kind: 'arena', noGroundSupport: true });
    }
    this.physics.registerBody(body, { kind: 'arena', grabbable: false });
    this.bodies.push(body);

    const group = new THREE.Group();
    const beamMat = new THREE.MeshStandardMaterial({ color: 0xf43f5e, roughness: 0.45, flatShading: true });
    const stripeMat = new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.45, flatShading: true });

    const makeBar = (rotY: number) => {
      const b = new THREE.Group();
      const bar = new THREE.Mesh(new THREE.BoxGeometry(length, 0.48, 0.48), beamMat);
      bar.castShadow = true;
      b.add(bar);
      for (const sx of [-length * 0.36, length * 0.36]) {
        const cap = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.52, 0.52), stripeMat);
        cap.position.x = sx;
        cap.castShadow = true;
        b.add(cap);
      }
      b.rotation.y = rotY;
      return b;
    };

    group.add(makeBar(0));
    if (quad) group.add(makeBar(Math.PI / 2));

    group.position.set(cx, cy, cz);
    this.root.add(group);
    this.sweepers.push({ body, mesh: group, cx, cy, cz, speed, angle: 0 });
  }

  private addSwingingHammer(
    anchorX: number,
    deckTopY: number,
    anchorZ: number,
    armLen: number,
    maxAngle: number,
    speed: number,
    phase: number,
  ): void {
    const anchorY = deckTopY + armLen + 0.92;

    // Overhead support gantry beam
    const postMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7, flatShading: true });
    const bar = new THREE.Mesh(new THREE.BoxGeometry(7.2, 0.42, 0.42), postMat);
    bar.position.set(anchorX, anchorY + 0.15, anchorZ);
    bar.castShadow = true;
    this.root.add(bar);

    for (const sx of [-3.4, 3.4]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.42, anchorY - deckTopY + 0.3, 0.42), postMat);
      post.position.set(anchorX + sx, (anchorY + deckTopY) / 2, anchorZ);
      post.castShadow = true;
      this.root.add(post);
    }

    const pivot = new THREE.Group();
    pivot.position.set(anchorX, anchorY, anchorZ);
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.11, armLen, 8),
      new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.55, flatShading: true }),
    );
    shaft.position.y = -armLen / 2;
    pivot.add(shaft);

    const head = new THREE.Mesh(
      new THREE.CylinderGeometry(0.55, 0.55, 1.35, 10),
      new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.42, flatShading: true }),
    );
    head.rotation.x = Math.PI / 2;
    head.position.y = -armLen;
    head.castShadow = true;
    pivot.add(head);

    for (const sz of [-0.62, 0.62]) {
      const trim = new THREE.Mesh(
        new THREE.CylinderGeometry(0.58, 0.58, 0.16, 10),
        new THREE.MeshStandardMaterial({ color: 0xfde047, roughness: 0.45, flatShading: true }),
      );
      trim.rotation.x = Math.PI / 2;
      trim.position.set(0, -armLen, sz);
      pivot.add(trim);
    }
    this.root.add(pivot);

    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(anchorX, anchorY - armLen, anchorZ),
    );
    const col = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cylinder(0.68, 0.56)
        .setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 })
        .setRestitution(0.65)
        .setFriction(0.5)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerBody(body, { kind: 'arena', grabbable: false });
    this.physics.registerCollider(col, { kind: 'arena', noGroundSupport: true });
    this.bodies.push(body);

    this.hammers.push({ body, pivot, anchorX, anchorY, anchorZ, armLen, maxAngle, speed, phase });
  }

  private addPushWall(
    deckTopY: number,
    cz: number,
    dir: number,
    travel: number,
    speed: number,
    phase: number,
  ): void {
    const w = 3.2;
    const h = 1.65;
    const d = 1.05;
    const cy = deckTopY + h / 2;
    const baseX = -dir * 3.8;

    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(baseX, cy, cz),
    );
    const col = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2)
        .setFriction(0.4)
        .setRestitution(0.45)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      body,
    );
    this.physics.registerBody(body, { kind: 'arena', grabbable: false });
    this.physics.registerCollider(col, { kind: 'arena', noGroundSupport: true });
    this.bodies.push(body);

    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({ color: 0xec4899, roughness: 0.45, flatShading: true }),
    );
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(w + 0.04, 0.25, d + 0.04),
      new THREE.MeshStandardMaterial({ color: 0xfef08a, roughness: 0.45, flatShading: true }),
    );
    stripe.position.y = 0.35;
    mesh.add(stripe);
    mesh.position.set(baseX, cy, cz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.root.add(mesh);

    this.pushWalls.push({ body, mesh, baseX, cy, cz, dir, travel, speed, phase });
  }

  private addBouncePad(
    x: number,
    topY: number,
    z: number,
    launchVx: number,
    launchVy: number,
    launchVz: number,
  ): void {
    const pad = new THREE.Mesh(
      new THREE.CylinderGeometry(1.25, 1.4, 0.28, 12),
      new THREE.MeshStandardMaterial({
        color: 0x34d399,
        emissive: 0x059669,
        emissiveIntensity: 0.45,
        roughness: 0.35,
        flatShading: true,
      }),
    );
    pad.position.set(x, topY + 0.14, z);
    pad.receiveShadow = true;
    pad.castShadow = true;
    this.root.add(pad);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.84, 0.08, 6, 18),
      new THREE.MeshBasicMaterial({ color: 0xfef08a }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.15;
    pad.add(ring);

    this.bouncePads.push({
      x,
      topY,
      z,
      halfW: 1.55,
      halfD: 1.55,
      launchVx,
      launchVy,
      launchVz,
      mesh: pad,
      pulseTimer: 0,
    });
  }

  private buildCourse(): void {
    const blueDeck = this.createDeckTexture('#38bdf8');
    const goldDeck = this.createDeckTexture('#facc15');
    const finishDeck = this.createDeckTexture('#10b981', true);

    // ─── Stage 0: Wide 3-Lane Starting Grid ───
    this.addStaticSlab(0, 0, 0, 8.6, 1.2, 6.4, blueDeck, 0x334155);
    const laneMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.45 });
    for (const lx of [-1.2, 1.2]) {
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.03, 4.4), laneMat);
      stripe.position.set(lx, 0.02, 0);
      this.root.add(stripe);
    }

    // ─── Stage 1: Branching Stepping Stones (Left & Right paths, crisp jump spacing!) ───
    this.addStaticSlab(-2.2, 0.25, -5.4, 3.1, 0.85, 2.9, 0xfde047, 0xca8a04);
    this.addStaticSlab(2.2, 0.25, -5.4, 3.1, 0.85, 2.9, 0x38bdf8, 0x0284c7);

    this.addStaticSlab(-1.85, 0.55, -9.7, 3.0, 0.85, 2.9, 0xfb923c, 0xc2410c);
    this.addStaticSlab(1.85, 0.55, -9.7, 3.0, 0.85, 2.9, 0x34d399, 0x047857);

    this.addStaticSlab(-1.95, 0.85, -14.0, 3.0, 0.85, 2.9, 0xfde047, 0xca8a04);
    this.addStaticSlab(1.95, 0.85, -14.0, 3.0, 0.85, 2.9, 0x38bdf8, 0x0284c7);

    // ─── Stage 2: Swinging Wrecking Hammer Gauntlet ───
    this.addStaticSlab(0, 1.0, -23.0, 6.2, 1.1, 11.4, blueDeck, 0x334155);
    this.addSwingingHammer(0, 1.0, -20.2, 3.8, 0.88, 1.95, 0);
    this.addSwingingHammer(0, 1.0, -25.8, 3.8, 0.88, 2.15, Math.PI * 0.9);

    // ─── Checkpoint 1 ───
    this.addStaticSlab(0, 1.0, -31.5, 6.2, 1.1, 4.8, goldDeck, 0x334155);
    this.addCheckpointArch(1, 0, 1.0, -31.5, 2.8);

    // ─── Stage 3: Triple Moving Shuttles (alternating X + middle Y bob!) ───
    this.addMovingPlatform(0, 1.0, -36.5, 4.2, 3.2, 2.5, 0, 1.35, 0);
    this.addMovingPlatform(0, 1.3, -41.4, 4.2, 3.2, 2.4, 0.55, 1.55, Math.PI * 0.7);
    this.addMovingPlatform(0, 1.15, -46.2, 4.2, 3.2, 2.5, 0, 1.65, Math.PI * 1.4);

    // ─── Checkpoint 2 ───
    this.addStaticSlab(0, 1.2, -50.8, 6.2, 1.1, 4.8, goldDeck, 0x334155);
    this.addCheckpointArch(2, 0, 1.2, -50.8, 2.8);

    // ─── Stage 4: Crusher Push-Wall Bridge ───
    this.addStaticSlab(0, 1.2, -60.2, 5.4, 1.1, 13.8, blueDeck, 0x334155);
    this.addPushWall(1.2, -56.2, 1, 2.9, 1.7, 0);
    this.addPushWall(1.2, -60.2, -1, 2.9, 1.85, Math.PI * 0.8);
    this.addPushWall(1.2, -64.2, 1, 2.9, 2.0, Math.PI * 1.5);

    // ─── Stage 5: Split Risk-Reward Balance Beams ───
    // Fast skinny center beam
    this.addStaticSlab(0, 1.2, -74.5, 1.05, 0.9, 11.4, 0xfacc15, 0xca8a04);
    // Wider angled side routes
    this.addStaticSlab(-2.3, 1.2, -71.8, 1.6, 0.9, 6.2, 0xfb7185, 0x9f1239);
    this.addStaticSlab(-2.0, 1.2, -78.2, 1.8, 0.9, 4.4, 0xfb7185, 0x9f1239);
    this.addStaticSlab(2.3, 1.2, -71.8, 1.6, 0.9, 6.2, 0x60a5fa, 0x1e40af);
    this.addStaticSlab(2.0, 1.2, -78.2, 1.8, 0.9, 4.4, 0x60a5fa, 0x1e40af);

    // ─── Checkpoint 3 ───
    this.addStaticSlab(0, 1.2, -83.8, 6.4, 1.1, 4.8, goldDeck, 0x334155);
    this.addCheckpointArch(3, 0, 1.2, -83.8, 2.9);

    // ─── Stage 6: Dual Counter-Rotating Quad Sweeper Octagon Rings! ───
    this.addOctagonDeck(0, 1.2, -91.5, 4.4, 1.05, 0x93c5fd, 0x1e3a8a);
    this.addCrossSweeper(0, 1.2, -91.5, 7.8, 1.35, true);

    this.addOctagonDeck(0, 1.2, -100.2, 4.2, 1.05, 0xfda4af, 0x881337);
    this.addCrossSweeper(0, 1.2, -100.2, 7.4, -1.55, true);

    // ─── Checkpoint 4 ───
    this.addStaticSlab(0, 1.2, -107.2, 6.0, 1.1, 4.6, goldDeck, 0x334155);
    this.addCheckpointArch(4, 0, 1.2, -107.2, 2.7);

    // ─── Stage 7: Zig-Zag Rising Bounce Pad Tower (safe landing zone + forward spring pad!) ───
    this.addStaticSlab(0, 1.2, -112.0, 4.6, 0.9, 4.0, 0x334155, 0x1e293b);
    this.addBouncePad(0, 1.2, -112.0, -3.55, 9.2, -6.2);

    this.addStaticSlab(-3.4, 3.2, -119.0, 5.2, 0.9, 6.2, 0x334155, 0x1e293b);
    this.addBouncePad(-3.4, 3.2, -120.4, 6.85, 9.1, -5.6);

    this.addStaticSlab(3.2, 5.0, -126.2, 5.2, 0.9, 6.2, 0x334155, 0x1e293b);
    this.addBouncePad(3.2, 5.0, -127.6, -3.3, 8.9, -6.4);

    // High summit landing terrace
    this.addStaticSlab(0, 6.4, -134.2, 6.8, 1.2, 6.4, blueDeck, 0x334155);

    // ─── Stage 8: Summit Finale Bridge + Finish Plaza! ───
    this.addStaticSlab(0, 6.4, -141.0, 5.6, 1.1, 9.8, 0xfde047, 0xca8a04);
    this.addCrossSweeper(0, 6.4, -141.2, 5.8, 1.9, false);

    // Huge Checkered Finish Plaza
    this.addStaticSlab(0, 6.4, FINISH_Z, 9.2, 1.4, 6.4, finishDeck, 0x1e293b);

    // Grand Golden Finish Archway
    const postGeo = new THREE.BoxGeometry(0.5, 4.8, 0.5);
    const goldMat = new THREE.MeshStandardMaterial({
      color: 0xfacc15,
      roughness: 0.35,
      metalness: 0.32,
      flatShading: true,
    });
    for (const s of [-1, 1]) {
      const p = new THREE.Mesh(postGeo, goldMat);
      p.position.set(s * 3.8, 6.4 + 2.4, FINISH_Z);
      p.castShadow = true;
      this.root.add(p);
    }
    const topBar = new THREE.Mesh(new THREE.BoxGeometry(8.2, 0.6, 0.54), goldMat);
    topBar.position.set(0, 6.4 + 4.8, FINISH_Z);
    topBar.castShadow = true;
    this.root.add(topBar);

    this.finishTrophyRing = new THREE.Mesh(
      new THREE.TorusGeometry(1.1, 0.16, 8, 24),
      new THREE.MeshStandardMaterial({
        color: 0xfef08a,
        emissive: 0xf59e0b,
        emissiveIntensity: 0.6,
        roughness: 0.25,
        flatShading: true,
      }),
    );
    this.finishTrophyRing.position.set(0, 6.4 + 2.5, FINISH_Z);
    this.root.add(this.finishTrophyRing);
  }

  private buildClouds(): void {
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true });
    const geo = new THREE.IcosahedronGeometry(1, 0);
    for (let i = 0; i < 28; i++) {
      const group = new THREE.Group();
      const puffs = 3 + (i % 3);
      for (let j = 0; j < puffs; j++) {
        const m = new THREE.Mesh(geo, mat);
        const s = 1.6 + Math.random() * 2.0;
        m.scale.set(s * 1.35, s * 0.72, s);
        m.position.set((j - puffs / 2) * 2.2, (Math.random() - 0.5) * 0.7, (Math.random() - 0.5) * 0.9);
        group.add(m);
      }
      group.position.set((Math.random() - 0.5) * 105, -6 + Math.random() * 22, 12 - Math.random() * 178);
      this.root.add(group);
      this.clouds.push({ group, speed: 0.4 + Math.random() * 0.65, wrapX: 56 });
    }
  }

  public setActive(active: boolean): void {
    this.active = active;
    this.root.visible = active;
    for (const b of this.bodies) {
      b.setEnabled(active);
    }
    if (active) {
      this.resetRun();
    }
  }

  public resetRun(): void {
    this.elapsed = 0;
    this.finishOrderCount = 0;
    for (const cp of this.checkpoints) {
      cp.playerReached = false;
      cp.pillarMatL.color.setHex(0x334155);
      cp.pillarMatR.color.setHex(0x334155);
      cp.bannerMat.color.setHex(0x94a3b8);
      cp.bannerMat.emissive.setHex(0x000000);
      cp.bannerMat.emissiveIntensity = 0;
    }
    for (const r of this.racers.values()) {
      r.checkpointIdx = 0;
      r.waypointIdx = 0;
      r.progress = 0;
      r.finished = false;
      r.finishTime = null;
      r.place = null;
      r.rank = 1;
      r.bounceCooldown = 0;
      r.respawnFreeze = 0;
    }
    for (const c of this.confetti) {
      this.root.remove(c.mesh);
      (c.mesh.material as THREE.Material).dispose();
    }
    this.confetti.length = 0;
  }

  public getRespawnPoint(racerId: string, slot: number): { x: number; y: number; z: number; yaw: number } {
    const rs = this.racers.get(racerId);
    if (!rs || rs.checkpointIdx === 0) return this.getStartSpawn(slot);
    const cp = this.checkpoints[rs.checkpointIdx - 1];
    const spread = slot === 0 ? 0 : slot === 1 ? -1.4 : 1.4;
    return { x: cp.spawn.x + spread, y: cp.spawn.y, z: cp.spawn.z, yaw: 0 };
  }

  public getRacerState(racerId: string): ParkourRacerState | undefined {
    return this.racers.get(racerId);
  }

  public getMovingPlatformXAt(z: number): number | null {
    for (const p of this.movingPlatforms) {
      if (Math.abs(p.baseZ - z) < 1.8) {
        return p.body.translation().x;
      }
    }
    return null;
  }

  public getState(): ParkourStateSnapshot {
    const list = Array.from(this.racers.values()).sort((a, b) => a.rank - b.rank);
    const p = list.find((r) => r.isPlayer);
    return {
      elapsed: this.elapsed,
      bestTime: this.bestTime,
      playerCheckpoint: p?.checkpointIdx ?? 0,
      totalCheckpoints: this.checkpoints.length,
      playerFinished: p?.finished ?? false,
      playerRank: p?.rank ?? 1,
      racers: list,
    };
  }

  private spawnConfetti(count = 44): void {
    const palette = [0xfacc15, 0xf43f5e, 0x38bdf8, 0x34d399, 0xa855f7, 0xffffff];
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({ color: palette[i % palette.length] });
      const mesh = new THREE.Mesh(this.confettiGeo, mat);
      mesh.position.set(this.finishPos.x + (Math.random() - 0.5) * 5.2, this.finishPos.y + 3.6, this.finishPos.z);
      this.root.add(mesh);
      this.confetti.push({
        mesh,
        vel: new THREE.Vector3((Math.random() - 0.5) * 9, 3.5 + Math.random() * 6, (Math.random() - 0.5) * 9),
        rotVel: new THREE.Vector3(Math.random() * 9, Math.random() * 9, Math.random() * 9),
        age: 0,
        maxAge: 2.8 + Math.random() * 1.4,
      });
    }
  }

  public fixedUpdate(characters: RagdollCharacter[], dt = FIXED_DT): void {
    if (!this.active) return;

    this.simTime += dt;
    const playerDone = Array.from(this.racers.values()).some((r) => r.isPlayer && r.finished);
    if (!playerDone) this.elapsed += dt;

    // 1. Update kinematic moving platforms
    for (const p of this.movingPlatforms) {
      const nx = p.baseX + Math.sin(this.simTime * p.speed + p.phase) * p.ampX;
      const ny = p.baseY + Math.cos(this.simTime * p.speed + p.phase) * p.ampY;
      p.body.setNextKinematicTranslation({ x: nx, y: ny, z: p.baseZ });
    }

    // 2. Update kinematic spinning sweepers
    for (const s of this.sweepers) {
      s.angle += s.speed * dt;
      this.tmpQuat.setFromAxisAngle(this.yAxis, s.angle);
      s.body.setNextKinematicRotation({
        x: this.tmpQuat.x,
        y: this.tmpQuat.y,
        z: this.tmpQuat.z,
        w: this.tmpQuat.w,
      });
    }

    // 3. Update kinematic swinging hammers
    for (const h of this.hammers) {
      const ang = Math.sin(this.simTime * h.speed + h.phase) * h.maxAngle;
      const hx = h.anchorX + Math.sin(ang) * h.armLen;
      const hy = h.anchorY - Math.cos(ang) * h.armLen;
      h.body.setNextKinematicTranslation({ x: hx, y: hy, z: h.anchorZ });
      this.tmpQuat.setFromAxisAngle(this.zAxis, ang);
      h.body.setNextKinematicRotation({
        x: this.tmpQuat.x,
        y: this.tmpQuat.y,
        z: this.tmpQuat.z,
        w: this.tmpQuat.w,
      });
    }

    // 4. Update kinematic push-walls
    for (const w of this.pushWalls) {
      const wave = (Math.sin(this.simTime * w.speed + w.phase) + 1) * 0.5;
      const eased = wave * wave * (3 - 2 * wave);
      const nx = w.baseX + w.dir * eased * w.travel;
      w.body.setNextKinematicTranslation({ x: nx, y: w.cy, z: w.cz });
    }

    // 5. Evaluate every racer independently!
    for (const c of characters) {
      if (c.isOut) continue;
      let rs = this.racers.get(c.id);
      if (!rs) continue;

      if (rs.bounceCooldown > 0) rs.bounceCooldown -= dt;
      const pp = c.pelvis.translation();

      // Track normalized progress 0..1 along course
      rs.progress = rs.finished ? 1 : Math.max(0, Math.min(0.999, -pp.z / -FINISH_Z));

      // Advance bot/player waypoint index cleanly when reaching platform plane
      while (rs.waypointIdx < this.waypoints.length - 1) {
        const wp = this.waypoints[rs.waypointIdx];
        const passedZ = pp.z < wp.z - wp.radius * 0.65;
        const closeZ = Math.abs(pp.z - wp.z) < 0.95 && Math.abs(pp.x - wp.x) < 4.5;
        if (passedZ || closeZ) {
          rs.waypointIdx++;
        } else {
          break;
        }
      }

      // Bounce pads (directional uniform velocity jump = zero joint explosion!)
      if (rs.bounceCooldown <= 0) {
        for (const pad of this.bouncePads) {
          if (
            Math.abs(pp.x - pad.x) < pad.halfW &&
            Math.abs(pp.z - pad.z) < pad.halfD &&
            pp.y >= pad.topY - 0.2 &&
            pp.y <= pad.topY + 1.5
          ) {
            rs.bounceCooldown = 0.55;
            pad.pulseTimer = 0.3;
            for (const entry of c.parts.values()) {
              entry.body.setLinvel({ x: pad.launchVx, y: pad.launchVy, z: pad.launchVz }, true);
            }
            c.grounded = false;
            this.callbacks.onBounce?.(c, new THREE.Vector3(pad.x, pad.topY + 0.3, pad.z));
            break;
          }
        }
      }

      // Per-racer Checkpoints
      for (const cp of this.checkpoints) {
        if (rs.checkpointIdx >= cp.index) continue;
        if (
          Math.abs(pp.x - cp.pos.x) < cp.halfW &&
          Math.abs(pp.z - cp.pos.z) < cp.halfD &&
          pp.y >= cp.topY - 0.6 &&
          pp.y <= cp.topY + 3.8
        ) {
          rs.checkpointIdx = cp.index;
          if (c.isPlayer && !cp.playerReached) {
            cp.playerReached = true;
            cp.pillarMatL.color.setHex(0x10b981);
            cp.pillarMatR.color.setHex(0x10b981);
            cp.bannerMat.color.setHex(0x34d399);
            cp.bannerMat.emissive.setHex(0x059669);
            cp.bannerMat.emissiveIntensity = 0.75;
          }
          this.callbacks.onCheckpoint?.(c, cp.index, this.checkpoints.length);
        }
      }

      // Finish Gate
      if (
        !rs.finished &&
        Math.abs(pp.x - this.finishPos.x) < this.finishHalfW &&
        Math.abs(pp.z - this.finishPos.z) < this.finishHalfD &&
        pp.y >= this.finishPos.y - 0.6 &&
        pp.y <= this.finishPos.y + 4.8
      ) {
        rs.finished = true;
        rs.progress = 1;
        this.finishOrderCount++;
        rs.place = this.finishOrderCount;
        rs.finishTime = this.elapsed;

        let isNewBest = false;
        if (c.isPlayer) {
          isNewBest = this.bestTime === null || this.elapsed < this.bestTime;
          if (isNewBest) {
            this.bestTime = this.elapsed;
            try {
              localStorage.setItem(BEST_TIME_KEY, this.elapsed.toFixed(3));
            } catch {
              // Ignore storage quota errors
            }
          }
        }
        this.spawnConfetti(c.isPlayer ? 56 : 26);
        this.callbacks.onFinish?.(c, this.elapsed, rs.place, isNewBest);
      }

      // Individual fall respawn back at this racer's last checkpoint
      if (pp.y < -7.5) {
        const rp = this.getRespawnPoint(c.id, c.slot);
        c.respawn(rp.x, rp.y, rp.z, rp.yaw);
        // Reset waypoint index to the checkpoint waypoint so AI resumes smoothly
        const cpZ = rp.z;
        let wpIdx = 0;
        for (let i = 0; i < this.waypoints.length; i++) {
          if (this.waypoints[i].z < cpZ - 1.2) {
            wpIdx = i;
            break;
          }
        }
        rs.waypointIdx = wpIdx;
        this.callbacks.onFallReset?.(c);
      }
    }

    // 6. Compute live race rankings (1..N)
    const sorted = Array.from(this.racers.values()).sort((a, b) => {
      if (a.finished && b.finished) return (a.place ?? 99) - (b.place ?? 99);
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.progress - a.progress;
    });
    sorted.forEach((r, idx) => {
      r.rank = idx + 1;
    });
  }

  public syncVisuals(dt: number): void {
    if (!this.active) return;

    for (const p of this.movingPlatforms) {
      const t = p.body.translation();
      p.mesh.position.set(t.x, t.y, t.z);
    }
    for (const s of this.sweepers) {
      const r = s.body.rotation();
      s.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
    for (const h of this.hammers) {
      const t = h.body.translation();
      const ang = Math.atan2(t.x - h.anchorX, h.anchorY - t.y);
      h.pivot.rotation.z = ang;
    }
    for (const w of this.pushWalls) {
      const t = w.body.translation();
      w.mesh.position.set(t.x, t.y, t.z);
    }
    for (const pad of this.bouncePads) {
      if (pad.pulseTimer > 0) {
        pad.pulseTimer = Math.max(0, pad.pulseTimer - dt);
        const k = pad.pulseTimer / 0.3;
        pad.mesh.scale.set(1 + k * 0.22, 1 + k * 0.65, 1 + k * 0.22);
      } else {
        pad.mesh.scale.set(1, 1, 1);
      }
    }
    if (this.finishTrophyRing) {
      this.finishTrophyRing.rotation.y += dt * 1.9;
      this.finishTrophyRing.position.y = 6.4 + 2.5 + Math.sin(this.simTime * 2.8) * 0.2;
    }
    for (const cloud of this.clouds) {
      cloud.group.position.x += cloud.speed * dt;
      if (cloud.group.position.x > cloud.wrapX) cloud.group.position.x = -cloud.wrapX;
    }
    for (let i = this.confetti.length - 1; i >= 0; i--) {
      const c = this.confetti[i];
      c.age += dt;
      if (c.age >= c.maxAge) {
        this.root.remove(c.mesh);
        (c.mesh.material as THREE.Material).dispose();
        this.confetti.splice(i, 1);
        continue;
      }
      c.mesh.position.addScaledVector(c.vel, dt);
      c.vel.y -= 7.5 * dt;
      c.mesh.rotation.x += c.rotVel.x * dt;
      c.mesh.rotation.y += c.rotVel.y * dt;
      c.mesh.rotation.z += c.rotVel.z * dt;
    }
  }

  public dispose(): void {
    this.confettiGeo.dispose();
  }
}
