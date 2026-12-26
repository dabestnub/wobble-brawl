import * as THREE from 'three';
import {
  FIXED_DT,
  GROUPS_ARENA,
  GROUPS_PROP,
  PhysicsContext,
  RAPIER,
} from './physics';
import { createContactShadow, createToyMaterial, setContactShadowOpacity } from './visuals';

export const ARENA_HALF_SIZE = 7.5;
export const RING_OUT_Y = -2.5;

interface CrateInstance {
  id: number;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: THREE.Group;
  shadow: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  hp: number;
  spawnGrace: number;
  broken: boolean;
}

interface PlankInstance {
  body: RAPIER.RigidBody;
  mesh: THREE.Mesh;
  shadow: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  age: number;
  maxAge: number;
}

interface PuffParticle {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  age: number;
  maxAge: number;
  startScale: number;
}

interface CloudInstance {
  group: THREE.Group;
  speed: number;
  wrapX: number;
}

const CRATE_SIZE = 0.86;
const CRATE_HALF = CRATE_SIZE / 2;
const CRATE_MASS = 6.5;
const CRATE_SPAWNS: Array<[number, number, number]> = [
  [-4.2, 0.55, -3.6],
  [4.3, 0.55, -3.2],
  [-4.4, 0.55, 3.3],
  [4.1, 0.55, 3.8],
  [0.0, 0.55, -4.6],
  [0.2, 1.45, -4.6],
];

export type BrawlMapId = 'rooftop' | 'candy' | 'neon';

const BRAWL_MAPS: Record<
  BrawlMapId,
  {
    tileA: string;
    tileB: string;
    ringA: string;
    ringB: string;
    borderA: string;
    borderB: string;
    side: number;
    belly: number;
    trim: number;
    post: number;
    cap: number;
    beacon: number;
    crateSpawns: Array<[number, number, number]>;
  }
> = {
  rooftop: {
    tileA: '#e6e8ec',
    tileB: '#d5d9e0',
    ringA: '#3b82f6',
    ringB: '#f43f5e',
    borderA: '#facc15',
    borderB: '#1e293b',
    side: 0x475569,
    belly: 0x334155,
    trim: 0xf59e0b,
    post: 0x1e293b,
    cap: 0xfacc15,
    beacon: 0xf43f5e,
    crateSpawns: CRATE_SPAWNS,
  },
  candy: {
    tileA: '#ffd7e8',
    tileB: '#ffb9cf',
    ringA: '#f43f8e',
    ringB: '#8b5cf6',
    borderA: '#fff2ad',
    borderB: '#d9468f',
    side: 0xc65388,
    belly: 0x783c79,
    trim: 0xffc857,
    post: 0x7e4577,
    cap: 0xff81a8,
    beacon: 0xa78bfa,
    crateSpawns: [
      [-4.6, 0.55, -1.8],
      [4.6, 0.55, 1.8],
      [-1.8, 0.55, 4.5],
      [1.8, 0.55, -4.5],
      [-2.7, 0.55, -2.7],
      [-2.7, 1.45, -2.7],
    ],
  },
  neon: {
    tileA: '#263b58',
    tileB: '#172840',
    ringA: '#22d3ee',
    ringB: '#c084fc',
    borderA: '#a3e635',
    borderB: '#111827',
    side: 0x334155,
    belly: 0x172033,
    trim: 0x84cc16,
    post: 0x111827,
    cap: 0x22d3ee,
    beacon: 0xc084fc,
    crateSpawns: [
      [-4.4, 0.55, 0],
      [4.4, 0.55, 0],
      [0, 0.55, -4.4],
      [0, 0.55, 4.4],
      [-3.3, 0.55, -3.3],
      [3.3, 1.45, 3.3],
    ],
  },
};

export class Arena {
  public readonly root = new THREE.Group();
  public mapId: BrawlMapId = 'rooftop';
  private readonly physics: PhysicsContext;
  private readonly onBodyRemoved: (bodyHandle: number) => void;
  private readonly onCrateBreak?: (pos: THREE.Vector3) => void;

  private readonly crates = new Map<number, CrateInstance>();
  private readonly planks: PlankInstance[] = [];
  private readonly particles: PuffParticle[] = [];
  private readonly clouds: CloudInstance[] = [];
  private readonly staticBodies: RAPIER.RigidBody[] = [];
  private active = true;

  private nextCrateId = 1;
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();

  private readonly plankGeo = new THREE.BoxGeometry(0.68, 0.12, 0.22);
  private readonly puffGeo = new THREE.IcosahedronGeometry(0.22, 0);
  private readonly crateBodyMat: THREE.MeshStandardMaterial;
  private readonly crateTrimMat: THREE.MeshStandardMaterial;
  private readonly plankMat: THREE.MeshStandardMaterial;
  private readonly puffMat: THREE.MeshBasicMaterial;
  private deckTexture: THREE.CanvasTexture | null = null;
  private deckTopMaterial: THREE.MeshStandardMaterial | null = null;
  private sideMaterial: THREE.MeshStandardMaterial | null = null;
  private bellyMaterial: THREE.MeshStandardMaterial | null = null;
  private trimMaterial: THREE.MeshStandardMaterial | null = null;
  private postMaterial: THREE.MeshStandardMaterial | null = null;
  private capMaterial: THREE.MeshStandardMaterial | null = null;
  private beaconMaterial: THREE.MeshBasicMaterial | null = null;

  constructor(
    scene: THREE.Scene,
    physics: PhysicsContext,
    callbacks: {
      onBodyRemoved: (bodyHandle: number) => void;
      onCrateBreak?: (pos: THREE.Vector3) => void;
    },
  ) {
    this.physics = physics;
    this.onBodyRemoved = callbacks.onBodyRemoved;
    this.onCrateBreak = callbacks.onCrateBreak;

    this.crateBodyMat = createToyMaterial(0xd99b52, 0.82);
    this.crateTrimMat = createToyMaterial(0x8d5524, 0.86);
    this.plankMat = createToyMaterial(0xc98a42, 0.82);
    this.puffMat = new THREE.MeshBasicMaterial({
      color: 0xfff3d6,
      transparent: true,
      opacity: 0.85,
    });

    this.buildSkyAndBackdrop();
    this.buildPlatform();
    this.resetProps();

    scene.add(this.root);
  }

  private createDeckTexture(mapId = this.mapId): THREE.CanvasTexture {
    const map = BRAWL_MAPS[mapId];
    const size = 512;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    // Warm concrete tile checkerboard
    const tiles = 8;
    const tile = size / tiles;
    for (let y = 0; y < tiles; y++) {
      for (let x = 0; x < tiles; x++) {
        ctx.fillStyle = (x + y) % 2 === 0 ? map.tileA : map.tileB;
        ctx.fillRect(x * tile, y * tile, tile, tile);
      }
    }

    // Center wrestling ring circle
    const c = size / 2;
    ctx.strokeStyle = map.ringA;
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.arc(c, c, size * 0.28, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = map.ringB;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(c, c, size * 0.14, 0, Math.PI * 2);
    ctx.stroke();

    // Crosshairs
    ctx.strokeStyle = 'rgba(51, 65, 85, 0.22)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(c - size * 0.28, c);
    ctx.lineTo(c + size * 0.28, c);
    ctx.moveTo(c, c - size * 0.28);
    ctx.lineTo(c, c + size * 0.28);
    ctx.stroke();

    // Hazard stripe border around all edges
    const border = 26;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, size, size);
    ctx.rect(border, border, size - border * 2, size - border * 2);
    ctx.clip('evenodd');

    ctx.fillStyle = map.borderA;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = map.borderB;
    const stripeW = 22;
    for (let i = -size; i < size * 2; i += stripeW * 2) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + stripeW, 0);
      ctx.lineTo(i + stripeW - size, size);
      ctx.lineTo(i - size, size);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    // Thin dark rim line inside hazard border
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 5;
    ctx.strokeRect(border, border, size - border * 2, size - border * 2);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  private buildSkyAndBackdrop(): void {
    // Low-poly stylized puffy clouds drifting around the floating ring
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.95,
      flatShading: true,
    });
    const puffGeo = new THREE.IcosahedronGeometry(1, 0);

    for (let i = 0; i < 14; i++) {
      const group = new THREE.Group();
      const clusters = 3 + (i % 3);
      for (let j = 0; j < clusters; j++) {
        const puff = new THREE.Mesh(puffGeo, cloudMat);
        const s = 1.4 + Math.random() * 1.6;
        puff.scale.set(s * 1.35, s * 0.72, s * 0.95);
        puff.position.set((j - clusters / 2) * 1.9, (Math.random() - 0.5) * 0.6, (Math.random() - 0.5) * 0.8);
        group.add(puff);
      }
      const x = (Math.random() - 0.5) * 84;
      const y = i < 7 ? 7 + Math.random() * 10 : -11 - Math.random() * 8;
      const z = -18 - Math.random() * 34 + (i % 2 === 0 ? 0 : 48);
      group.position.set(x, y, z);
      this.root.add(group);
      this.clouds.push({
        group,
        speed: 0.5 + Math.random() * 0.7,
        wrapX: 46,
      });
    }

    // Distant floating pastel rooftop silhouettes for depth & verticality
    const islandTopColors = [0x94d2bd, 0xe9c46a, 0xa8dadc, 0xf4a261];
    const rockMat = new THREE.MeshStandardMaterial({
      color: 0x64748b,
      roughness: 0.92,
      flatShading: true,
    });

    const backdropCoords: Array<[number, number, number, number]> = [
      [-26, -6, -24, 5.5],
      [27, -9, -20, 6.2],
      [-29, -12, 16, 4.8],
      [24, -4, 24, 4.2],
      [0, -16, -34, 8.0],
    ];

    backdropCoords.forEach(([x, y, z, r], idx) => {
      const pillar = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.CylinderGeometry(r * 0.95, r * 0.38, 12, 6),
        rockMat,
      );
      body.position.y = -6.5;
      pillar.add(body);

      const cap = new THREE.Mesh(
        new THREE.CylinderGeometry(r, r * 0.95, 1.4, 6),
        new THREE.MeshStandardMaterial({
          color: islandTopColors[idx % islandTopColors.length],
          roughness: 0.85,
          flatShading: true,
        }),
      );
      cap.position.y = -0.3;
      pillar.add(cap);

      // Tiny blocky rooftop prop on distant island
      const tower = new THREE.Mesh(
        new THREE.BoxGeometry(r * 0.42, 2.2 + (idx % 3) * 1.1, r * 0.42),
        new THREE.MeshStandardMaterial({
          color: 0xf1f5f9,
          roughness: 0.75,
          flatShading: true,
        }),
      );
      tower.position.set(r * 0.15, 1.3, -r * 0.1);
      pillar.add(tower);

      pillar.position.set(x, y, z);
      this.root.add(pillar);
    });
  }

  private buildPlatform(): void {
    const deckH = 1.6;
    const deckHalfH = deckH / 2;

    // Physics body for the floating rooftop slab
    const deckBody = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, -deckHalfH, 0),
    );
    const deckCollider = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(ARENA_HALF_SIZE, deckHalfH, ARENA_HALF_SIZE)
        .setFriction(1.8)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.03)
        .setCollisionGroups(GROUPS_ARENA)
        .setSolverGroups(GROUPS_ARENA),
      deckBody,
    );
    this.physics.registerBody(deckBody, { kind: 'arena', grabbable: false });
    this.physics.registerCollider(deckCollider, { kind: 'arena' });
    this.staticBodies.push(deckBody);

    // Top visual slab with checkerboard + ring + hazard rim
    this.deckTexture = this.createDeckTexture();
    this.deckTopMaterial = new THREE.MeshStandardMaterial({
      map: this.deckTexture,
      roughness: 0.78,
      metalness: 0.04,
    });
    this.sideMaterial = new THREE.MeshStandardMaterial({
      color: BRAWL_MAPS[this.mapId].side,
      roughness: 0.85,
      flatShading: true,
    });
    const deckGeo = new THREE.BoxGeometry(ARENA_HALF_SIZE * 2, deckH, ARENA_HALF_SIZE * 2);
    const deckMesh = new THREE.Mesh(deckGeo, [
      this.sideMaterial,
      this.sideMaterial,
      this.deckTopMaterial,
      this.sideMaterial,
      this.sideMaterial,
      this.sideMaterial,
    ]);
    deckMesh.position.y = -deckHalfH;
    deckMesh.receiveShadow = true;
    deckMesh.castShadow = true;
    this.root.add(deckMesh);

    // Underside stylized steel frame & tapered concrete belly
    this.bellyMaterial = new THREE.MeshStandardMaterial({
      color: BRAWL_MAPS[this.mapId].belly,
      roughness: 0.88,
      flatShading: true,
    });
    const belly = new THREE.Mesh(
      new THREE.CylinderGeometry(ARENA_HALF_SIZE * 1.18, 2.8, 4.2, 4),
      this.bellyMaterial,
    );
    belly.rotation.y = Math.PI / 4;
    belly.position.y = -deckH - 2.05;
    this.root.add(belly);

    // Yellow trim band around the perimeter rim
    this.trimMaterial = new THREE.MeshStandardMaterial({
      color: BRAWL_MAPS[this.mapId].trim,
      roughness: 0.55,
      flatShading: true,
    });
    const rimThickness = 0.24;
    const rimHeight = 0.34;
    const rimLen = ARENA_HALF_SIZE * 2 + rimThickness;
    const rimSpecs: Array<[number, number, number, number, number]> = [
      [0, -0.14, -ARENA_HALF_SIZE - rimThickness * 0.4, rimLen, rimThickness],
      [0, -0.14, ARENA_HALF_SIZE + rimThickness * 0.4, rimLen, rimThickness],
      [-ARENA_HALF_SIZE - rimThickness * 0.4, -0.14, 0, rimThickness, rimLen],
      [ARENA_HALF_SIZE + rimThickness * 0.4, -0.14, 0, rimThickness, rimLen],
    ];
    for (const [x, y, z, w, d] of rimSpecs) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, rimHeight, d), this.trimMaterial);
      m.position.set(x, y, z);
      m.receiveShadow = true;
      this.root.add(m);
    }

    // 4 chunky grab-able corner bollards (leaves wide open drop-offs on every side!)
    this.postMaterial = new THREE.MeshStandardMaterial({
      color: BRAWL_MAPS[this.mapId].post,
      roughness: 0.65,
      flatShading: true,
    });
    this.capMaterial = new THREE.MeshStandardMaterial({
      color: BRAWL_MAPS[this.mapId].cap,
      roughness: 0.45,
      flatShading: true,
    });
    const offset = ARENA_HALF_SIZE - 0.55;
    const corners: Array<[number, number]> = [
      [-offset, -offset],
      [offset, -offset],
      [-offset, offset],
      [offset, offset],
    ];
    for (const [cx, cz] of corners) {
      const postBody = this.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(cx, 0.58, cz),
      );
      const postCol = this.physics.world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.58, 0.34)
          .setFriction(0.9)
          .setRestitution(0.15)
          .setCollisionGroups(GROUPS_ARENA)
          .setSolverGroups(GROUPS_ARENA),
        postBody,
      );
      this.physics.registerBody(postBody, { kind: 'arena', grabbable: true });
      this.physics.registerCollider(postCol, { kind: 'arena' });
      this.staticBodies.push(postBody);

      const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.36, 1.16, 8), this.postMaterial);
      postMesh.position.set(cx, 0.58, cz);
      postMesh.castShadow = true;
      postMesh.receiveShadow = true;
      this.root.add(postMesh);

      const capMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.22, 8), this.capMaterial);
      capMesh.position.set(cx, 1.18, cz);
      capMesh.castShadow = true;
      this.root.add(capMesh);
    }

    // Small underside red beacon light orbs at corners for extra vibe
    this.beaconMaterial = new THREE.MeshBasicMaterial({ color: BRAWL_MAPS[this.mapId].beacon });
    const beaconGeo = new THREE.SphereGeometry(0.18, 8, 6);
    for (const [cx, cz] of corners) {
      const b = new THREE.Mesh(beaconGeo, this.beaconMaterial);
      b.position.set(cx * 1.06, -deckH + 0.1, cz * 1.06);
      this.root.add(b);
    }
  }

  private buildCrateMesh(): THREE.Group {
    const group = new THREE.Group();
    const core = new THREE.Mesh(
      new THREE.BoxGeometry(CRATE_SIZE * 0.94, CRATE_SIZE * 0.94, CRATE_SIZE * 0.94),
      this.crateBodyMat,
    );
    core.castShadow = true;
    core.receiveShadow = true;
    group.add(core);

    // Chunky wooden edge frame rails
    const frameGeoH = new THREE.BoxGeometry(CRATE_SIZE + 0.02, 0.12, CRATE_SIZE + 0.02);
    const topFrame = new THREE.Mesh(frameGeoH, this.crateTrimMat);
    topFrame.position.y = CRATE_HALF - 0.06;
    topFrame.castShadow = true;
    group.add(topFrame);

    const botFrame = new THREE.Mesh(frameGeoH, this.crateTrimMat);
    botFrame.position.y = -CRATE_HALF + 0.06;
    botFrame.castShadow = true;
    group.add(botFrame);

    const diagGeo = new THREE.BoxGeometry(CRATE_SIZE * 1.12, 0.09, CRATE_SIZE + 0.03);
    const diag = new THREE.Mesh(diagGeo, this.crateTrimMat);
    diag.rotation.z = Math.PI / 4;
    group.add(diag);

    return group;
  }

  public spawnCrate(x: number, y: number, z: number): void {
    const id = this.nextCrateId++;
    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setLinearDamping(0.45)
        .setAngularDamping(0.85),
    );
    const collider = this.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(CRATE_HALF, CRATE_HALF, CRATE_HALF)
        .setMass(CRATE_MASS)
        .setFriction(0.75)
        .setRestitution(0.12)
        .setCollisionGroups(GROUPS_PROP)
        .setSolverGroups(GROUPS_PROP)
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(120),
      body,
    );

    this.physics.registerBody(body, { kind: 'crate', crateId: id, grabbable: true });
    this.physics.registerCollider(collider, { kind: 'crate', crateId: id });

    const mesh = this.buildCrateMesh();
    mesh.position.set(x, y, z);
    this.root.add(mesh);
    const shadow = createContactShadow(0.34);
    shadow.position.set(x, 0.026, z);
    shadow.scale.set(1.25, 1.25, 1);
    this.root.add(shadow);

    this.crates.set(id, {
      id,
      body,
      collider,
      mesh,
      shadow,
      hp: 100,
      spawnGrace: 0.9,
      broken: false,
    });
  }

  public resetProps(): void {
    for (const crate of this.crates.values()) {
      this.onBodyRemoved(crate.body.handle);
      this.physics.safeRemoveBody(crate.body);
      this.root.remove(crate.mesh);
      this.removeContactShadow(crate.shadow);
    }
    this.crates.clear();

    for (const plank of this.planks) {
      this.onBodyRemoved(plank.body.handle);
      this.physics.safeRemoveBody(plank.body);
      this.root.remove(plank.mesh);
      this.removeContactShadow(plank.shadow);
    }
    this.planks.length = 0;

    for (const p of this.particles) {
      this.root.remove(p.mesh);
    }
    this.particles.length = 0;

    for (const [x, y, z] of BRAWL_MAPS[this.mapId].crateSpawns) {
      this.spawnCrate(x, y, z);
    }
  }

  public setMap(mapId: BrawlMapId): void {
    if (this.mapId === mapId) return;
    this.mapId = mapId;
    const map = BRAWL_MAPS[mapId];
    this.deckTexture?.dispose();
    this.deckTexture = this.createDeckTexture(mapId);
    if (this.deckTopMaterial) {
      this.deckTopMaterial.map = this.deckTexture;
      this.deckTopMaterial.needsUpdate = true;
    }
    this.sideMaterial?.color.setHex(map.side);
    this.bellyMaterial?.color.setHex(map.belly);
    this.trimMaterial?.color.setHex(map.trim);
    this.postMaterial?.color.setHex(map.post);
    this.capMaterial?.color.setHex(map.cap);
    this.beaconMaterial?.color.setHex(map.beacon);
    if (this.active) this.resetProps();
  }

  private shatterCrate(crate: CrateInstance): void {
    if (crate.broken) return;
    crate.broken = true;

    const pos = crate.body.translation();
    const vel = crate.body.linvel();
    const center = new THREE.Vector3(pos.x, pos.y, pos.z);

    this.onBodyRemoved(crate.body.handle);
    this.physics.safeRemoveBody(crate.body);
    this.root.remove(crate.mesh);
    this.removeContactShadow(crate.shadow);
    this.crates.delete(crate.id);

    // Spawn 5 flying wooden planks
    const plankCount = 5;
    for (let i = 0; i < plankCount; i++) {
      const ang = (i / plankCount) * Math.PI * 2 + Math.random() * 0.5;
      const ox = Math.cos(ang) * 0.28;
      const oz = Math.sin(ang) * 0.28;
      const oy = (Math.random() - 0.5) * 0.3;

      const body = this.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(center.x + ox, center.y + oy, center.z + oz)
          .setLinearDamping(0.35)
          .setAngularDamping(0.6)
          .setLinvel(
            vel.x * 0.5 + Math.cos(ang) * (2.5 + Math.random() * 2.5),
            Math.max(1.5, vel.y * 0.4 + 2.8 + Math.random() * 1.8),
            vel.z * 0.5 + Math.sin(ang) * (2.5 + Math.random() * 2.5),
          )
          .setAngvel(
            {
              x: (Math.random() - 0.5) * 10,
              y: (Math.random() - 0.5) * 10,
              z: (Math.random() - 0.5) * 10,
            },
          ),
      );
      const col = this.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.34, 0.06, 0.11)
          .setMass(0.85)
          .setFriction(0.65)
          .setRestitution(0.18)
          .setCollisionGroups(GROUPS_PROP)
          .setSolverGroups(GROUPS_PROP),
        body,
      );
      this.physics.registerBody(body, { kind: 'plank', grabbable: true });
      this.physics.registerCollider(col, { kind: 'plank' });

      const mesh = new THREE.Mesh(this.plankGeo, this.plankMat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.position.set(center.x + ox, center.y + oy, center.z + oz);
      this.root.add(mesh);

      const shadow = createContactShadow(0.3);
      shadow.position.set(center.x + ox, 0.026, center.z + oz);
      shadow.scale.set(0.9, 0.72, 1);
      this.root.add(shadow);
      this.planks.push({ body, mesh, shadow, age: 0, maxAge: 14 });
    }

    // Spawn dust puff particles
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(this.puffGeo, this.puffMat.clone());
      m.position.copy(center);
      this.root.add(m);
      this.particles.push({
        mesh: m,
        vel: new THREE.Vector3(
          (Math.random() - 0.5) * 5,
          1.5 + Math.random() * 3.5,
          (Math.random() - 0.5) * 5,
        ),
        age: 0,
        maxAge: 0.45 + Math.random() * 0.25,
        startScale: 0.7 + Math.random() * 0.8,
      });
    }

    this.onCrateBreak?.(center);
  }

  public damageCrateByCollider(colliderHandle: number, amount: number): void {
    const meta = this.physics.getColliderMeta(colliderHandle);
    if (!meta || meta.kind !== 'crate' || meta.crateId === undefined) return;
    const crate = this.crates.get(meta.crateId);
    if (!crate || crate.broken || crate.spawnGrace > 0) return;
    crate.hp -= amount;
    if (crate.hp <= 0) {
      this.shatterCrate(crate);
    }
  }

  public setActive(active: boolean): void {
    this.active = active;
    this.root.visible = active;
    for (const b of this.staticBodies) {
      b.setEnabled(active);
    }
    for (const crate of this.crates.values()) {
      if (!active) this.onBodyRemoved(crate.body.handle);
      crate.body.setEnabled(active);
    }
    for (const plank of this.planks) {
      if (!active) this.onBodyRemoved(plank.body.handle);
      plank.body.setEnabled(active);
    }
    if (active) {
      this.resetProps();
    }
  }

  public fixedUpdate(dt = FIXED_DT): void {
    if (!this.active) return;
    // Process crate impact forces from this physics step
    const toBreak: CrateInstance[] = [];
    for (const ev of this.physics.contactForces) {
      const m1 = this.physics.getColliderMeta(ev.collider1);
      const m2 = this.physics.getColliderMeta(ev.collider2);
      const dv = (ev.maxForceMagnitude * dt) / CRATE_MASS;
      if (dv < 4.8) continue;

      if (m1?.kind === 'crate' && m1.crateId !== undefined) {
        const c = this.crates.get(m1.crateId);
        if (c && !c.broken && c.spawnGrace <= 0) {
          c.hp -= (dv - 4.0) * 32;
          if (c.hp <= 0) toBreak.push(c);
        }
      }
      if (m2?.kind === 'crate' && m2.crateId !== undefined) {
        const c = this.crates.get(m2.crateId);
        if (c && !c.broken && c.spawnGrace <= 0) {
          c.hp -= (dv - 4.0) * 32;
          if (c.hp <= 0) toBreak.push(c);
        }
      }
    }
    for (const c of toBreak) {
      this.shatterCrate(c);
    }

    // Tick crate spawn grace & clean up ring-out crates
    for (const crate of Array.from(this.crates.values())) {
      if (crate.spawnGrace > 0) crate.spawnGrace -= dt;
      if (crate.body.translation().y < RING_OUT_Y - 2) {
        this.onBodyRemoved(crate.body.handle);
        this.physics.safeRemoveBody(crate.body);
        this.root.remove(crate.mesh);
        this.removeContactShadow(crate.shadow);
        this.crates.delete(crate.id);
      }
    }

    // Clean up old / fallen planks
    for (let i = this.planks.length - 1; i >= 0; i--) {
      const plank = this.planks[i];
      plank.age += dt;
      if (plank.age >= plank.maxAge || plank.body.translation().y < RING_OUT_Y - 2) {
        this.onBodyRemoved(plank.body.handle);
        this.physics.safeRemoveBody(plank.body);
        this.root.remove(plank.mesh);
        this.removeContactShadow(plank.shadow);
        this.planks.splice(i, 1);
      }
    }

    // Respawn fresh crate occasionally if fewer than 2 remain
    if (this.crates.size < 2) {
      const rx = (Math.random() - 0.5) * 8;
      const rz = (Math.random() - 0.5) * 8;
      this.spawnCrate(rx, 4.5, rz);
    }
  }

  public syncVisuals(dt: number): void {
    for (const crate of this.crates.values()) {
      const t = crate.body.translation();
      const r = crate.body.rotation();
      this.tmpVec.set(t.x, t.y, t.z);
      this.tmpQuat.set(r.x, r.y, r.z, r.w);
      crate.mesh.position.copy(this.tmpVec);
      crate.mesh.quaternion.copy(this.tmpQuat);
      crate.shadow.position.set(t.x, 0.026, t.z);
      const crateHeight = Math.max(0, t.y - CRATE_HALF);
      crate.shadow.scale.set(1.25 + crateHeight * 0.1, 1.25 + crateHeight * 0.1, 1);
      setContactShadowOpacity(crate.shadow, Math.max(0.08, 0.34 - crateHeight * 0.07));
    }

    for (const plank of this.planks) {
      const t = plank.body.translation();
      const r = plank.body.rotation();
      plank.mesh.position.set(t.x, t.y, t.z);
      plank.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      plank.shadow.position.set(t.x, 0.026, t.z);
      const plankHeight = Math.max(0, t.y - 0.12);
      plank.shadow.scale.set(0.9 + plankHeight * 0.06, 0.72 + plankHeight * 0.05, 1);
      setContactShadowOpacity(plank.shadow, Math.max(0.08, 0.3 - plankHeight * 0.06));
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt;
      if (p.age >= p.maxAge) {
        this.root.remove(p.mesh);
        (p.mesh.material as THREE.Material).dispose();
        this.particles.splice(i, 1);
        continue;
      }
      const k = p.age / p.maxAge;
      p.mesh.position.addScaledVector(p.vel, dt);
      p.vel.y -= 6 * dt;
      const scale = p.startScale * (1 - k * 0.7);
      p.mesh.scale.setScalar(scale);
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = (1 - k) * 0.85;
    }

    for (const cloud of this.clouds) {
      cloud.group.position.x += cloud.speed * dt;
      if (cloud.group.position.x > cloud.wrapX) {
        cloud.group.position.x = -cloud.wrapX;
      }
    }
  }

  public getCratePositions(): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    for (const crate of this.crates.values()) {
      const t = crate.body.translation();
      out.push(new THREE.Vector3(t.x, t.y, t.z));
    }
    return out;
  }

  public dispose(): void {
    for (const crate of this.crates.values()) this.removeContactShadow(crate.shadow);
    for (const plank of this.planks) this.removeContactShadow(plank.shadow);
    this.plankGeo.dispose();
    this.puffGeo.dispose();
    this.crateBodyMat.dispose();
    this.crateTrimMat.dispose();
    this.plankMat.dispose();
    this.puffMat.dispose();
    this.deckTexture?.dispose();
  }

  private removeContactShadow(shadow: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>): void {
    this.root.remove(shadow);
    shadow.geometry.dispose();
    shadow.material.dispose();
  }
}
