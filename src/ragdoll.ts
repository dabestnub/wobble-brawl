import * as THREE from 'three';
import { ARENA_HALF_SIZE } from './arena';
import {
  FIXED_DT,
  characterGroupBit,
  makeInteractionGroups,
  makeCharacterGroups,
  PhysicsContext,
  RAPIER,
} from './physics';
import { createContactShadow, createToyMaterial, setContactShadowOpacity } from './visuals';

const KO_FLASH_DURATION = 0.22;

export type RagdollPartName =
  | 'pelvis'
  | 'torso'
  | 'head'
  | 'leftUpperArm'
  | 'leftForearm'
  | 'rightUpperArm'
  | 'rightForearm'
  | 'leftThigh'
  | 'leftShin'
  | 'rightThigh'
  | 'rightShin';

export type HandSide = 'left' | 'right';
export type SpecialPower = 'flashDash' | 'arrowShot';

export interface RagdollInput {
  /** World-space horizontal movement direction (magnitude 0..1) */
  moveX: number;
  moveZ: number;
  /** Rising-edge jump request */
  jump: boolean;
  /** Held left-hand grab */
  grabLeft: boolean;
  /** Held right-hand grab */
  grabRight: boolean;
  /** Rising-edge punch impulse from quick tap */
  punchLeft: boolean;
  punchRight: boolean;
  /** Lift grabbed objects/opponents upward */
  lift: boolean;
  /** Rising-edge headbutt / lunge attack */
  headbutt: boolean;
  /** Rising-edge dodge dash/roll request */
  dodge?: boolean;
  /** Rising-edge throw request for currently grabbed dynamic targets */
  throw?: boolean;
  /** Rising-edge character special power */
  special?: boolean;
  /** Optional desired facing yaw when stationary & grabbing */
  aimYaw?: number | null;
}

export interface RagdollConfig {
  id: string;
  name: string;
  slot: number;
  isPlayer: boolean;
  primaryColor: number;
  accentColor: number;
  gloveColor: number;
  pantsColor: number;
  accessory: 'headband' | 'visor' | 'mohawk' | 'archer';
  specialPower?: SpecialPower;
  spawn: { x: number; y: number; z: number; yaw?: number };
}

interface GrabState {
  side: HandSide;
  joint: RAPIER.ImpulseJoint;
  targetBody: RAPIER.RigidBody;
  targetBodyHandle: number;
  targetOwnerId?: string;
  targetIsDynamic: boolean;
  targetMass: number;
  grabTime: number;
}

interface PartEntry {
  name: RagdollPartName;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  mesh: THREE.Object3D;
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const LOCAL_X = new THREE.Vector3(1, 0, 0);
const LOCAL_Z = new THREE.Vector3(0, 0, 1);
const HAND_LOCAL_ANCHOR = { x: 0, y: -0.21, z: 0 };

function createFivePointStarGeometry(outerR = 0.14, innerR = 0.06, depth = 0.04): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i / 10) * Math.PI * 2 - Math.PI / 2;
    const x = Math.cos(angle) * r;
    const y = Math.sin(angle) * r;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false });
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normalizeAngle(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function lerpAngle(current: number, target: number, alpha: number): number {
  return current + normalizeAngle(target - current) * alpha;
}

export interface FloorGrabTarget {
  body: RAPIER.RigidBody;
  ownerId?: string;
  isKO: boolean;
  pos: THREE.Vector3;
}

export interface RagdollCallbacks {
  onKO?: (victim: RagdollCharacter, attackerId?: string) => void;
  onGrab?: (grabber: RagdollCharacter, targetOwnerId?: string) => void;
  onLiftOwner?: (lifter: RagdollCharacter, targetOwnerId: string, dt: number) => void;
  onHit?: (pos: THREE.Vector3, intensity: number) => void;
  onJump?: (pos: THREE.Vector3) => void;
  onLand?: (pos: THREE.Vector3, intensity: number) => void;
  onFootstep?: (pos: THREE.Vector3, intensity: number) => void;
  onHeadbutt?: (pos: THREE.Vector3) => void;
  onDodge?: (dodger: RagdollCharacter, dir: THREE.Vector3) => void;
  onDodgeTrail?: (dodger: RagdollCharacter) => void;
  onPerfectDodge?: (dodger: RagdollCharacter, pos: THREE.Vector3) => void;
  onSpecialWindup?: (fighter: RagdollCharacter, power: SpecialPower) => void;
  onThrow?: (
    thrower: RagdollCharacter,
    pos: THREE.Vector3,
    dir: THREE.Vector3,
    targetOwnerId?: string,
    targetBody?: RAPIER.RigidBody,
  ) => void;
  onSpecial?: (fighter: RagdollCharacter, power: SpecialPower) => void;
  getFloorGrabTarget?: (grabber: RagdollCharacter) => FloorGrabTarget | null;
  isOwnerKO?: (ownerId: string) => boolean;
}

export class RagdollCharacter {
  public readonly id: string;
  public name: string;
  public readonly slot: number;
  public readonly isPlayer: boolean;
  public readonly config: RagdollConfig;
  public readonly rootGroup = new THREE.Group();

  public readonly parts = new Map<RagdollPartName, PartEntry>();
  public readonly pelvis: RAPIER.RigidBody;
  public readonly torso: RAPIER.RigidBody;
  public readonly head: RAPIER.RigidBody;
  public readonly leftUpperArm: RAPIER.RigidBody;
  public readonly leftForearm: RAPIER.RigidBody;
  public readonly rightUpperArm: RAPIER.RigidBody;
  public readonly rightForearm: RAPIER.RigidBody;
  public readonly leftThigh: RAPIER.RigidBody;
  public readonly leftShin: RAPIER.RigidBody;
  public readonly rightThigh: RAPIER.RigidBody;
  public readonly rightShin: RAPIER.RigidBody;

  public readonly headCollider: RAPIER.Collider;
  public readonly leftHandSensor: RAPIER.Collider;
  public readonly rightHandSensor: RAPIER.Collider;
  public readonly leftForearmCollider: RAPIER.Collider;
  public readonly rightForearmCollider: RAPIER.Collider;

  public facingYaw = 0;
  public grounded = false;
  public groundDist = 0.92;
  public koTimer = 0;
  public dodgeTimer = 0;
  public specialDashTimer = 0;
  public dodgeCooldown = 0;
  public spawnGraceTimer = 0.7;
  public isOut = false;
  public respawnTimer = 0;
  public score = 0;
  public specialPower: SpecialPower;
  public specialCooldown = 0;
  public specialCooldownDuration = 5.5;

  public lastAttackerId?: string;
  public lastAttackerTimer = 0;

  public leftGrab: GrabState | null = null;
  public rightGrab: GrabState | null = null;

  private readonly physics: PhysicsContext;
  private readonly callbacks: RagdollCallbacks;
  private readonly joints: RAPIER.ImpulseJoint[] = [];
  private readonly collisionGroups: number;
  private readonly ignoredCharacterCollisionTimers = new Map<number, number>();

  private walkPhase = 0;
  private runBlend = 0;
  private moveBlend = 0;
  private airBlend = 0;
  private knockbackGrace = 0;
  private regrabLockout = 0;
  private throwAnimTimer = 0;
  private dodgeTrailTimer = 0;
  private perfectDodgeCooldown = 0;
  private dodgeDirX = 0;
  private dodgeDirZ = -1;
  private dodgeLocalFwd = 1;
  private dodgeLocalSide = 0;
  private prevStepIdx = 0;
  private crouchBlend = 0;
  // Smoothed arm target angles so transitions between idle/run/punch/headbutt/grab stay silky
  private lUpperPitch = 0.2;
  private lForePitch = 0.62;
  private lArmYawOff = 0;
  private lArmRoll = -0.22;
  private rUpperPitch = 0.2;
  private rForePitch = 0.62;
  private rArmYawOff = 0;
  private rArmRoll = 0.22;
  private activeFloorTarget: FloorGrabTarget | null = null;
  private idlePhase = Math.random() * Math.PI * 2;
  private prevFacingYaw = 0;
  private turnRate = 0;
  private wasGrounded = true;
  private prevPelvisVy = 0;
  private recoveryTimer = 0;
  private landSquashTimer = 0;
  private jumpStretchTimer = 0;
  private blinkCooldown = 2.0 + Math.random() * 2.5;
  private blinkTimer = 0;
  private animTime = 0;
  private jumpCooldown = 0;
  private headbuttCooldown = 0;
  private punchLeftCooldown = 0;
  private punchRightCooldown = 0;
  private attackActiveTimer = 0;
  private specialAnimTimer = 0;
  private pendingSpecial: SpecialPower | null = null;
  private pendingSpecialDelay = 0;
  private attackType: 'none' | 'headbutt' | 'punchLeft' | 'punchRight' = 'none';
  private attackHitIds = new Set<string>();
  private koFlashTimer = 0;
  private impactCooldown = 0;
  private lastSpeed = 0;

  private readonly bodyMat: THREE.MeshPhysicalMaterial;
  private readonly headMat: THREE.MeshPhysicalMaterial;
  private readonly pantsMat: THREE.MeshPhysicalMaterial;
  private readonly leftGloveMat: THREE.MeshPhysicalMaterial;
  private readonly rightGloveMat: THREE.MeshPhysicalMaterial;
  private readonly koStarsGroup = new THREE.Group();
  private koStarSpin = 0;

  // Animated facial & secondary-motion refs
  private leftEyeMesh!: THREE.Mesh;
  private rightEyeMesh!: THREE.Mesh;
  private headbandTail1: THREE.Mesh | null = null;
  private headbandTail2: THREE.Mesh | null = null;
  private archerBow: THREE.Group | null = null;
  private torsoVisualPivot!: THREE.Group;
  private headVisualPivot!: THREE.Group;
  private groundRing: THREE.Mesh | null = null;
  private readonly contactShadow: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private squashAmt = 0; // + = stretched vertically, - = squashed flat
  private squashVel = 0;

  // Scratch math objects to avoid per-step GC allocations
  private readonly qTarget = new THREE.Quaternion();
  private readonly qCurr = new THREE.Quaternion();
  private readonly qErr = new THREE.Quaternion();
  private readonly qAux = new THREE.Quaternion();
  private readonly qYaw = new THREE.Quaternion();
  private readonly qPitch = new THREE.Quaternion();
  private readonly qRoll = new THREE.Quaternion();
  private readonly vErr = new THREE.Vector3();
  private readonly vTmp = new THREE.Vector3();
  private readonly vFwd = new THREE.Vector3();
  private readonly vRight = new THREE.Vector3();

  private readonly basePrimaryColor: THREE.Color;
  private readonly koFlashColor = new THREE.Color(0xffffff);

  constructor(
    scene: THREE.Scene,
    physics: PhysicsContext,
    config: RagdollConfig,
    callbacks: RagdollCallbacks = {},
  ) {
    this.id = config.id;
    this.name = config.name;
    this.specialPower = config.specialPower ?? 'flashDash';
    this.specialCooldownDuration = this.specialPower === 'arrowShot' ? 6.5 : 5.5;
    this.slot = config.slot;
    this.isPlayer = config.isPlayer;
    this.config = config;
    this.physics = physics;
    this.callbacks = callbacks;
    this.facingYaw = config.spawn.yaw ?? 0;
    this.collisionGroups = makeCharacterGroups(config.slot);

    this.basePrimaryColor = new THREE.Color(config.primaryColor);
    this.bodyMat = createToyMaterial(config.primaryColor, 0.7);
    this.headMat = createToyMaterial(config.primaryColor, 0.64);
    this.pantsMat = createToyMaterial(config.pantsColor, 0.78);
    this.leftGloveMat = createToyMaterial(config.gloveColor, 0.66);
    this.rightGloveMat = createToyMaterial(config.gloveColor, 0.66);

    const sx = config.spawn.x;
    const sy = config.spawn.y;
    const sz = config.spawn.z;

    // ─── Create 11 Articulated Rigid Bodies (standing vertically, facing -Z) ───
    const pelvisPart = this.createPart(
      'pelvis',
      { x: sx, y: sy + 0.68, z: sz },
      RAPIER.ColliderDesc.cuboid(0.25, 0.13, 0.17)
        .setMass(10.0)
        .setFriction(0.85)
        .setRestitution(0.04),
      new THREE.Group(),
      2.4,
      0.68,
    );
    const torsoPart = this.createPart(
      'torso',
      { x: sx, y: sy + 1.04, z: sz },
      RAPIER.ColliderDesc.cuboid(0.28, 0.24, 0.19)
        .setMass(12.0)
        .setFriction(0.7)
        .setRestitution(0.05),
      this.buildTorsoMesh(),
      2.4,
      0.68,
    );
    const headPart = this.createPart(
      'head',
      { x: sx, y: sy + 1.46, z: sz },
      RAPIER.ColliderDesc.ball(0.3)
        .setMass(4.5)
        .setFriction(0.5)
        .setRestitution(0.18)
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(85),
      this.buildHeadMesh(),
      2.6,
      0.45,
    );

    const lUpperArm = this.createPart(
      'leftUpperArm',
      { x: sx - 0.35, y: sy + 1.02, z: sz },
      RAPIER.ColliderDesc.capsule(0.14, 0.088).setMass(2.5).setFriction(0.6).setRestitution(0.1),
      this.buildLimbCapsuleMesh(0.08, 0.1, this.bodyMat),
      3.0,
      0.5,
    );
    const lForearm = this.createPart(
      'leftForearm',
      { x: sx - 0.35, y: sy + 0.67, z: sz },
      RAPIER.ColliderDesc.capsule(0.13, 0.084).setMass(2.0).setFriction(0.95).setRestitution(0.1),
      this.buildForearmMesh('left'),
      3.0,
      0.45,
    );

    const rUpperArm = this.createPart(
      'rightUpperArm',
      { x: sx + 0.35, y: sy + 1.02, z: sz },
      RAPIER.ColliderDesc.capsule(0.14, 0.088).setMass(2.5).setFriction(0.6).setRestitution(0.1),
      this.buildLimbCapsuleMesh(0.08, 0.1, this.bodyMat),
      3.0,
      0.5,
    );
    const rForearm = this.createPart(
      'rightForearm',
      { x: sx + 0.35, y: sy + 0.67, z: sz },
      RAPIER.ColliderDesc.capsule(0.13, 0.084).setMass(2.0).setFriction(0.95).setRestitution(0.1),
      this.buildForearmMesh('right'),
      3.0,
      0.45,
    );

    const lThigh = this.createPart(
      'leftThigh',
      { x: sx - 0.16, y: sy + 0.49, z: sz },
      RAPIER.ColliderDesc.capsule(0.075, 0.085).setMass(4.0).setFriction(0.65).setRestitution(0.05),
      this.buildLimbCapsuleMesh(0.075, 0.085, this.pantsMat),
      3.0,
      0.5,
    );
    const lShin = this.createPart(
      'leftShin',
      { x: sx - 0.16, y: sy + 0.27, z: sz },
      RAPIER.ColliderDesc.capsule(0.075, 0.085)
        .setMass(3.5)
        .setFriction(1.9)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.02),
      this.buildShinMesh(),
      3.0,
      0.55,
    );

    const rThigh = this.createPart(
      'rightThigh',
      { x: sx + 0.16, y: sy + 0.49, z: sz },
      RAPIER.ColliderDesc.capsule(0.075, 0.085).setMass(4.0).setFriction(0.75).setRestitution(0.04),
      this.buildLimbCapsuleMesh(0.075, 0.085, this.pantsMat),
      3.0,
      0.55,
    );
    const rShin = this.createPart(
      'rightShin',
      { x: sx + 0.16, y: sy + 0.27, z: sz },
      RAPIER.ColliderDesc.capsule(0.075, 0.085)
        .setMass(3.5)
        .setFriction(1.9)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.02),
      this.buildShinMesh(),
      3.0,
      0.55,
    );

    this.pelvis = pelvisPart.body;
    this.torso = torsoPart.body;
    this.head = headPart.body;
    this.headCollider = headPart.collider;
    this.leftUpperArm = lUpperArm.body;
    this.leftForearm = lForearm.body;
    this.leftForearmCollider = lForearm.collider;
    this.rightUpperArm = rUpperArm.body;
    this.rightForearm = rForearm.body;
    this.rightForearmCollider = rForearm.collider;
    this.leftThigh = lThigh.body;
    this.leftShin = lShin.body;
    this.rightThigh = rThigh.body;
    this.rightShin = rShin.body;

    // Attach forgiving grab sensor spheres at the tip of each forearm
    this.leftHandSensor = this.createHandSensor(this.leftForearm, 'left');
    this.rightHandSensor = this.createHandSensor(this.rightForearm, 'right');

    // ─── Connect Articulated Joints (Internal contacts disabled!) ───
    // Waist: Pelvis <-> Torso
    this.addSphericalJoint(this.pelvis, this.torso, { x: 0, y: 0.13, z: 0 }, { x: 0, y: -0.23, z: 0 });
    // Neck: Torso <-> Head
    this.addSphericalJoint(this.torso, this.head, { x: 0, y: 0.22, z: 0 }, { x: 0, y: -0.20, z: 0 });

    // Shoulders: Torso <-> Upper Arms
    this.addSphericalJoint(this.torso, this.leftUpperArm, { x: -0.35, y: 0.16, z: 0 }, { x: 0, y: 0.18, z: 0 });
    this.addSphericalJoint(this.torso, this.rightUpperArm, { x: 0.35, y: 0.16, z: 0 }, { x: 0, y: 0.18, z: 0 });

    // Elbows: Upper Arms <-> Forearms (revolute around +X; positive angle bends forward toward -Z)
    this.addRevoluteJoint(this.leftUpperArm, this.leftForearm, { x: 0, y: -0.18, z: 0 }, { x: 0, y: 0.17, z: 0 }, 0, 2.25);
    this.addRevoluteJoint(this.rightUpperArm, this.rightForearm, { x: 0, y: -0.18, z: 0 }, { x: 0, y: 0.17, z: 0 }, 0, 2.25);

    // Hips: Pelvis <-> Thighs
    this.addSphericalJoint(this.pelvis, this.leftThigh, { x: -0.16, y: -0.07, z: 0 }, { x: 0, y: 0.12, z: 0 });
    this.addSphericalJoint(this.pelvis, this.rightThigh, { x: 0.16, y: -0.07, z: 0 }, { x: 0, y: 0.12, z: 0 });

    // Knees: Thighs <-> Shins (revolute around +X; negative angle bends backward toward +Z)
    this.addRevoluteJoint(this.leftThigh, this.leftShin, { x: 0, y: -0.11, z: 0 }, { x: 0, y: 0.11, z: 0 }, -2.15, 0.05);
    this.addRevoluteJoint(this.rightThigh, this.rightShin, { x: 0, y: -0.11, z: 0 }, { x: 0, y: 0.11, z: 0 }, -2.15, 0.05);

    // Build spinning KO stars halo
    this.buildKOStars();
    this.rootGroup.add(this.koStarsGroup);

    this.contactShadow = createContactShadow(0.34);
    this.contactShadow.scale.set(1.6, 1.2, 1);
    this.rootGroup.add(this.contactShadow);

    const ringGeo = new THREE.TorusGeometry(0.48, 0.028, 6, 40);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = createToyMaterial(config.primaryColor, 0.62);
    ringMat.emissive.setHex(config.primaryColor);
    ringMat.emissiveIntensity = 0.12;
    ringMat.transparent = true;
    ringMat.opacity = 0.72;
    ringMat.depthWrite = false;
    this.groundRing = new THREE.Mesh(ringGeo, ringMat);
    this.rootGroup.add(this.groundRing);

    // Apply initial facing yaw cleanly without twist
    this.respawn(sx, sy, sz, config.spawn.yaw ?? 0);

    scene.add(this.rootGroup);
  }

  private createPart(
    name: RagdollPartName,
    pos: { x: number; y: number; z: number },
    colDesc: RAPIER.ColliderDesc,
    mesh: THREE.Object3D,
    angDamp: number,
    linDamp: number,
  ): PartEntry {
    const body = this.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setLinearDamping(linDamp)
        .setAngularDamping(angDamp)
        .setAdditionalSolverIterations(2)
        .setCcdEnabled(true)
        .setCanSleep(false),
    );
    colDesc.setCollisionGroups(this.collisionGroups).setSolverGroups(this.collisionGroups);
    const collider = this.physics.world.createCollider(colDesc, body);

    this.physics.registerBody(body, {
      kind: 'ragdoll',
      ownerId: this.id,
      part: name,
      grabbable: true,
    });
    this.physics.registerCollider(collider, {
      kind: 'ragdoll',
      ownerId: this.id,
      part: name,
    });

    mesh.position.set(pos.x, pos.y, pos.z);
    this.rootGroup.add(mesh);

    const entry: PartEntry = { name, body, collider, mesh };
    this.parts.set(name, entry);
    return entry;
  }

  private createHandSensor(forearm: RAPIER.RigidBody, side: HandSide): RAPIER.Collider {
    const sensor = this.physics.world.createCollider(
      RAPIER.ColliderDesc.ball(0.17)
        .setTranslation(HAND_LOCAL_ANCHOR.x, HAND_LOCAL_ANCHOR.y, HAND_LOCAL_ANCHOR.z)
        .setSensor(true)
        .setDensity(0.0)
        .setCollisionGroups(this.collisionGroups)
        .setSolverGroups(0),
      forearm,
    );
    this.physics.registerCollider(sensor, {
      kind: 'ragdoll',
      ownerId: this.id,
      part: side === 'left' ? 'leftForearm' : 'rightForearm',
      isHandSensor: true,
      handSide: side,
    });
    return sensor;
  }

  private addSphericalJoint(
    parent: RAPIER.RigidBody,
    child: RAPIER.RigidBody,
    anchor1: { x: number; y: number; z: number },
    anchor2: { x: number; y: number; z: number },
  ): RAPIER.ImpulseJoint {
    const joint = this.physics.world.createImpulseJoint(
      RAPIER.JointData.spherical(anchor1, anchor2),
      parent,
      child,
      true,
    );
    joint.setContactsEnabled(false);
    this.joints.push(joint);
    return joint;
  }

  private addRevoluteJoint(
    parent: RAPIER.RigidBody,
    child: RAPIER.RigidBody,
    anchor1: { x: number; y: number; z: number },
    anchor2: { x: number; y: number; z: number },
    minLimit: number,
    maxLimit: number,
  ): RAPIER.ImpulseJoint {
    const data = RAPIER.JointData.revolute(anchor1, anchor2, { x: 1, y: 0, z: 0 });
    data.limitsEnabled = true;
    data.limits = [minLimit, maxLimit];
    const joint = this.physics.world.createImpulseJoint(data, parent, child, true);
    joint.setContactsEnabled(false);
    this.joints.push(joint);
    return joint;
  }

  private buildTorsoMesh(): THREE.Group {
    const g = new THREE.Group();
    const pivot = new THREE.Group();
    this.torsoVisualPivot = pivot;
    g.add(pivot);

    const body = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), this.bodyMat);
    body.scale.set(0.38, 0.48, 0.31);
    body.position.y = -0.16;
    body.castShadow = true;
    body.receiveShadow = true;
    pivot.add(body);

    const emblem = new THREE.Mesh(
      new THREE.CircleGeometry(0.085, 24),
      new THREE.MeshStandardMaterial({ color: this.config.accentColor, roughness: 0.5 }),
    );
    emblem.rotation.y = Math.PI;
    emblem.position.set(0, -0.195, -0.308);
    pivot.add(emblem);
    return g;
  }

  private buildHeadMesh(): THREE.Group {
    const g = new THREE.Group();
    const pivot = new THREE.Group();
    this.headVisualPivot = pivot;
    g.add(pivot);

    const skull = new THREE.Mesh(new THREE.SphereGeometry(0.33, 32, 24), this.headMat);
    skull.scale.set(1.04, 0.98, 1.0);
    skull.castShadow = true;
    skull.receiveShadow = true;
    pivot.add(skull);

    // Cute chunky eyes on -Z (front!) with blink support
    const whiteMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.25 });
    const pupilMat = new THREE.MeshBasicMaterial({ color: 0x0f172a });

    const eyeGeo = new THREE.SphereGeometry(1, 20, 16);
    eyeGeo.scale(0.074, 0.084, 0.036);
    const pupilGeo = new THREE.SphereGeometry(1, 16, 12);
    pupilGeo.scale(0.04, 0.047, 0.02);
    const leftEye = new THREE.Mesh(eyeGeo, whiteMat);
    leftEye.position.set(-0.11, 0.055, -0.302);
    const leftPupil = new THREE.Mesh(pupilGeo, pupilMat);
    leftPupil.position.set(0, -0.002, -0.03);
    const leftGlint = new THREE.Mesh(new THREE.SphereGeometry(0.011, 12, 8), whiteMat);
    leftGlint.position.set(-0.014, 0.017, -0.045);
    leftPupil.add(leftGlint);
    leftEye.add(leftPupil);
    pivot.add(leftEye);
    this.leftEyeMesh = leftEye;

    const rightEye = new THREE.Mesh(eyeGeo, whiteMat);
    rightEye.position.set(0.11, 0.055, -0.302);
    const rightPupil = new THREE.Mesh(pupilGeo, pupilMat);
    rightPupil.position.set(0, -0.002, -0.03);
    const rightGlint = new THREE.Mesh(new THREE.SphereGeometry(0.011, 12, 8), whiteMat);
    rightGlint.position.set(-0.014, 0.017, -0.045);
    rightPupil.add(rightGlint);
    rightEye.add(rightPupil);
    pivot.add(rightEye);
    this.rightEyeMesh = rightEye;

    const cheekMat = new THREE.MeshStandardMaterial({ color: 0xfb7185, roughness: 0.65 });
    const cheekGeo = new THREE.SphereGeometry(1, 16, 12);
    cheekGeo.scale(0.06, 0.038, 0.02);
    for (const x of [-0.215, 0.215]) {
      const cheek = new THREE.Mesh(cheekGeo, cheekMat);
      cheek.position.set(x, -0.09, -0.27);
      pivot.add(cheek);
    }

    const smile = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-0.05, -0.13, -0.32),
        new THREE.Vector3(0, -0.15, -0.331),
        new THREE.Vector3(0.05, -0.13, -0.32),
      ]),
      new THREE.LineBasicMaterial({ color: 0x7f1d1d }),
    );
    pivot.add(smile);

    // Distinct silhouette accessory per character
    const accMat = new THREE.MeshStandardMaterial({
      color: this.config.accentColor,
      roughness: 0.45,
      flatShading: false,
    });
    const antennaStemGeo = new THREE.CylinderGeometry(0.022, 0.038, 0.16, 6);
    for (const side of [-1, 1]) {
      const stem = new THREE.Mesh(antennaStemGeo, this.headMat);
      stem.position.set(side * 0.13, 0.34, 0.015);
      stem.rotation.z = side * -0.16;
      pivot.add(stem);

      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.072, 16, 12), accMat);
      tip.position.set(side * 0.15, 0.425, 0.015);
      pivot.add(tip);
    }
    if (this.config.accessory === 'headband') {
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.245, 0.035, 6, 16), accMat);
      band.rotation.x = Math.PI / 2;
      band.position.y = 0.125;
      pivot.add(band);
      // Trailing animated knot tails on +Z (back)
      const tail1 = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.028, 0.18), accMat);
      tail1.geometry.translate(0, 0, 0.08);
      tail1.position.set(-0.04, 0.115, 0.22);
      tail1.rotation.set(0.25, -0.2, 0);
      pivot.add(tail1);
      this.headbandTail1 = tail1;

      const tail2 = new THREE.Mesh(new THREE.BoxGeometry(0.056, 0.026, 0.14), accMat);
      tail2.geometry.translate(0, 0, 0.06);
      tail2.position.set(0.045, 0.125, 0.22);
      tail2.rotation.set(0.15, 0.22, 0);
      pivot.add(tail2);
      this.headbandTail2 = tail2;
    } else if (this.config.accessory === 'visor') {
      const visor = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.045, 0.20), accMat);
      visor.position.set(0, 0.14, -0.17);
      visor.rotation.x = 0.1;
      pivot.add(visor);
    } else if (this.config.accessory === 'mohawk') {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.18, 0.34), accMat);
      fin.position.set(0, 0.24, 0.02);
      pivot.add(fin);
    }

    return g;
  }

  private buildLimbCapsuleMesh(halfH: number, radius: number, mat: THREE.Material): THREE.Mesh {
    const m = new THREE.Mesh(new THREE.CapsuleGeometry(radius, halfH * 2, 8, 16), mat);
    m.castShadow = true;
    m.receiveShadow = true;
    return m;
  }

  private buildForearmMesh(side: HandSide): THREE.Group {
    const g = new THREE.Group();
    const arm = new THREE.Mesh(new THREE.CapsuleGeometry(0.1, 0.17, 8, 16), this.bodyMat);
    arm.castShadow = true;
    g.add(arm);

    const gloveMat = side === 'left' ? this.leftGloveMat : this.rightGloveMat;
    const fist = new THREE.Mesh(new THREE.SphereGeometry(0.15, 20, 16), gloveMat);
    fist.position.set(0, -0.14, 0);
    fist.castShadow = true;
    g.add(fist);
    return g;
  }

  private buildShinMesh(): THREE.Group {
    const g = new THREE.Group();
    const calf = new THREE.Mesh(new THREE.CapsuleGeometry(0.085, 0.15, 8, 16), this.pantsMat);
    calf.castShadow = true;
    g.add(calf);

    const boot = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 16),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.72 }),
    );
    boot.scale.set(0.14, 0.09, 0.18);
    boot.position.set(0, -0.07, -0.04);
    boot.castShadow = true;
    boot.receiveShadow = true;
    g.add(boot);
    return g;
  }

  private buildKOStars(): void {
    const starGeo = createFivePointStarGeometry(0.12, 0.05, 0.035);
    starGeo.center();
    const starMat = new THREE.MeshBasicMaterial({ color: 0xfde047 });
    const count = 4;
    for (let i = 0; i < count; i++) {
      const s = new THREE.Mesh(starGeo, starMat);
      const a = (i / count) * Math.PI * 2;
      s.position.set(Math.cos(a) * 0.34, 0, Math.sin(a) * 0.34);
      this.koStarsGroup.add(s);
    }
    this.koStarsGroup.visible = false;
  }

  public getPosition(): THREE.Vector3 {
    const t = this.pelvis.translation();
    return new THREE.Vector3(t.x, t.y, t.z);
  }

  public getVelocity(): THREE.Vector3 {
    const v = this.pelvis.linvel();
    return new THREE.Vector3(v.x, v.y, v.z);
  }

  public isGrabbingAny(): boolean {
    return this.leftGrab !== null || this.rightGrab !== null;
  }

  public hasDynamicGrab(): boolean {
    return Boolean(
      (this.leftGrab && this.leftGrab.targetIsDynamic) ||
        (this.rightGrab && this.rightGrab.targetIsDynamic),
    );
  }

  public isGrabbingOwner(ownerId: string): boolean {
    return this.leftGrab?.targetOwnerId === ownerId || this.rightGrab?.targetOwnerId === ownerId;
  }

  public getAllBodyHandles(): Set<number> {
    const s = new Set<number>();
    for (const p of this.parts.values()) s.add(p.body.handle);
    return s;
  }

  public markAttacker(attackerId: string): void {
    if (attackerId === this.id) return;
    this.lastAttackerId = attackerId;
    this.lastAttackerTimer = 6.0;
  }

  private setArcherBow(enabled: boolean): void {
    if (enabled === Boolean(this.archerBow)) return;
    if (!enabled) {
      if (this.archerBow) {
        this.rootGroup.remove(this.archerBow);
        this.archerBow.traverse((obj) => {
          if (obj instanceof THREE.Mesh || obj instanceof THREE.Line) {
            obj.geometry.dispose();
            const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const material of materials) material.dispose();
          }
        });
        this.archerBow = null;
      }
      return;
    }

    const bow = new THREE.Group();
    const wood = new THREE.MeshStandardMaterial({ color: 0x92400e, roughness: 0.6 });
    const stringMat = new THREE.LineBasicMaterial({ color: 0xfef3c7 });
    const arc = new THREE.Mesh(new THREE.TorusGeometry(0.34, 0.035, 6, 18, Math.PI), wood);
    arc.rotation.z = Math.PI / 2;
    bow.add(arc);
    const string = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, -0.34, 0),
        new THREE.Vector3(0, 0.34, 0),
      ]),
      stringMat,
    );
    bow.add(string);
    const quiver = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.07, 0.52, 6),
      new THREE.MeshStandardMaterial({ color: 0x78350f, roughness: 0.72 }),
    );
    quiver.rotation.z = -0.2;
    quiver.position.set(-0.2, 0.02, 0.025);
    bow.add(quiver);
    this.archerBow = bow;
    this.rootGroup.add(bow);
  }

  public setPlayerArchetype(archetype: {
    name: string;
    primaryColor: number;
    gloveColor: number;
    pantsColor: number;
    accessory: RagdollConfig['accessory'];
    specialPower: SpecialPower;
  }): void {
    this.name = archetype.name;
    this.config.name = archetype.name;
    this.config.primaryColor = archetype.primaryColor;
    this.config.gloveColor = archetype.gloveColor;
    this.config.pantsColor = archetype.pantsColor;
    this.config.accessory = archetype.accessory;
    this.config.specialPower = archetype.specialPower;
    this.specialPower = archetype.specialPower;
    this.specialCooldownDuration = this.specialPower === 'arrowShot' ? 6.5 : 5.5;
    this.specialCooldown = 0;
    this.basePrimaryColor.setHex(archetype.primaryColor);
    this.bodyMat.color.setHex(archetype.primaryColor);
    this.headMat.color.setHex(archetype.primaryColor);
    this.pantsMat.color.setHex(archetype.pantsColor);
    this.leftGloveMat.color.setHex(archetype.gloveColor);
    this.rightGloveMat.color.setHex(archetype.gloveColor);
    if (this.groundRing?.material instanceof THREE.MeshPhysicalMaterial) {
      this.groundRing.material.color.setHex(archetype.primaryColor);
      this.groundRing.material.emissive.setHex(archetype.primaryColor);
    }
    this.setArcherBow(archetype.accessory === 'archer');
  }

  public applySpecialKnockback(attackerId: string, dirX: number, dirZ: number, strength: number): void {
    if (this.isOut) return;
    this.markAttacker(attackerId);
    this.knockbackGrace = 0.55;
    this.pelvis.applyImpulse({ x: dirX * strength * 0.42, y: strength * 0.11, z: dirZ * strength * 0.42 }, true);
    this.torso.applyImpulse({ x: dirX * strength * 0.48, y: strength * 0.16, z: dirZ * strength * 0.48 }, true);
    this.head.applyImpulse({ x: dirX * strength * 0.1, y: strength * 0.04, z: dirZ * strength * 0.1 }, true);
  }

  public respawn(x: number, y: number, z: number, yaw = 0): void {
    this.releaseGrab('left', false);
    this.releaseGrab('right', false);
    this.ignoredCharacterCollisionTimers.clear();
    this.applyCharacterCollisionGroups();

    this.facingYaw = yaw;
    this.prevFacingYaw = yaw;
    this.turnRate = 0;
    this.wasGrounded = true;
    this.prevPelvisVy = 0;
    this.recoveryTimer = 0;
    this.landSquashTimer = 0;
    this.jumpStretchTimer = 0;
    this.squashAmt = 0;
    this.squashVel = 0;
    this.koTimer = 0;
    this.koFlashTimer = 0;
    this.spawnGraceTimer = 0.8;
    this.impactCooldown = 0.4;
    this.isOut = false;
    this.respawnTimer = 0;
    this.attackActiveTimer = 0;
    this.specialAnimTimer = 0;
    this.pendingSpecial = null;
    this.pendingSpecialDelay = 0;
    this.attackType = 'none';
    this.specialCooldown = 0;
    this.attackHitIds.clear();
    this.lastAttackerId = undefined;
    this.lastAttackerTimer = 0;
    this.walkPhase = 0;
    this.runBlend = 0;
    this.moveBlend = 0;
    this.airBlend = 0;
    this.knockbackGrace = 0;
    this.regrabLockout = 0;
    this.throwAnimTimer = 0;
    this.dodgeTimer = 0;
    this.specialDashTimer = 0;
    this.dodgeCooldown = 0;
    this.dodgeTrailTimer = 0;
    this.perfectDodgeCooldown = 0;
    this.dodgeLocalFwd = 1;
    this.dodgeLocalSide = 0;
    this.prevStepIdx = 0;
    this.crouchBlend = 0;
    this.activeFloorTarget = null;
    this.lUpperPitch = 0.2;
    this.lForePitch = 0.62;
    this.lArmYawOff = 0;
    this.lArmRoll = -0.22;
    this.rUpperPitch = 0.2;
    this.rForePitch = 0.62;
    this.rArmYawOff = 0;
    this.rArmRoll = 0.22;

    this.qYaw.setFromAxisAngle(WORLD_UP, yaw);

    const offsets: Record<RagdollPartName, [number, number, number]> = {
      pelvis: [0, 0.68, 0],
      torso: [0, 1.04, 0],
      head: [0, 1.46, 0],
      leftUpperArm: [-0.35, 1.02, 0],
      leftForearm: [-0.35, 0.67, 0],
      rightUpperArm: [0.35, 1.02, 0],
      rightForearm: [0.35, 0.67, 0],
      leftThigh: [-0.16, 0.49, 0],
      leftShin: [-0.16, 0.27, 0],
      rightThigh: [0.16, 0.49, 0],
      rightShin: [0.16, 0.27, 0],
    };

    for (const [name, entry] of this.parts.entries()) {
      const [ox, oy, oz] = offsets[name];
      this.vTmp.set(x + ox, y + oy, z + oz);
      // Rotate horizontal offset around spawn center by yaw
      const dx = ox;
      const dz = oz;
      const cos = Math.cos(yaw);
      const sin = Math.sin(yaw);
      entry.body.setTranslation(
        { x: x + dx * cos + dz * sin, y: y + oy, z: z - dx * sin + dz * cos },
        true,
      );
      entry.body.setRotation(
        { x: this.qYaw.x, y: this.qYaw.y, z: this.qYaw.z, w: this.qYaw.w },
        true,
      );
      entry.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      entry.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      entry.body.setEnabled(true);
    }

    this.rootGroup.visible = true;
    this.setLimpDamping(false);
    this.physics.world.propagateModifiedBodyPositionsToColliders();
  }

  public setOutOfPlay(): void {
    this.isOut = true;
    this.respawnTimer = 3.0;
    this.releaseGrab('left', false);
    this.releaseGrab('right', false);
    for (const entry of this.parts.values()) {
      entry.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      entry.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      entry.body.setEnabled(false);
    }
    this.rootGroup.visible = false;
  }

  public ignoreCollisionsWithCharacter(slot: number, duration: number): void {
    this.ignoredCharacterCollisionTimers.set(
      slot,
      Math.max(this.ignoredCharacterCollisionTimers.get(slot) ?? 0, duration),
    );
    this.applyCharacterCollisionGroups();
  }

  private applyCharacterCollisionGroups(): void {
    let filter = 0xffff & ~characterGroupBit(this.slot);
    for (const slot of this.ignoredCharacterCollisionTimers.keys()) {
      filter &= ~characterGroupBit(slot);
    }
    const groups = makeInteractionGroups(characterGroupBit(this.slot), filter);
    for (const part of this.parts.values()) {
      part.collider.setCollisionGroups(groups);
      part.collider.setSolverGroups(groups);
    }
    this.leftHandSensor.setCollisionGroups(groups);
    this.rightHandSensor.setCollisionGroups(groups);
  }

  private updateIgnoredCharacterCollisions(dt: number): void {
    let changed = false;
    for (const [slot, remaining] of this.ignoredCharacterCollisionTimers) {
      const next = remaining - dt;
      if (next <= 0) {
        this.ignoredCharacterCollisionTimers.delete(slot);
        changed = true;
      } else {
        this.ignoredCharacterCollisionTimers.set(slot, next);
      }
    }
    if (changed) this.applyCharacterCollisionGroups();
  }

  public releaseGrabsTargeting(bodyHandle: number): void {
    if (this.leftGrab && this.leftGrab.targetBodyHandle === bodyHandle) {
      this.releaseGrab('left', false);
    }
    if (this.rightGrab && this.rightGrab.targetBodyHandle === bodyHandle) {
      this.releaseGrab('right', false);
    }
  }

  public releaseAllGrabs(applyThrow = false): void {
    this.releaseGrab('left', applyThrow);
    this.releaseGrab('right', applyThrow);
  }

  public triggerPerfectDodge(): void {
    if (this.dodgeTimer <= 0 || this.perfectDodgeCooldown > 0) return;
    this.perfectDodgeCooldown = 0.45;
    // Reward clutch timing by refunding half the dodge cooldown!
    this.dodgeCooldown = Math.min(this.dodgeCooldown, 0.24);
    const p = this.torso.translation();
    this.callbacks.onPerfectDodge?.(this, new THREE.Vector3(p.x, p.y, p.z));
  }

  public isAttacking(): boolean {
    return this.attackActiveTimer > 0 && this.attackType !== 'none';
  }

  public triggerKO(duration = 3.0, attackerId?: string, knockDir?: THREE.Vector3): void {
    if (this.isOut || this.spawnGraceTimer > 0) return;
    if (this.dodgeTimer > 0) {
      this.triggerPerfectDodge();
      return;
    }
    const wasKO = this.koTimer > 0;
    this.koTimer = Math.max(this.koTimer, duration);
    if (!wasKO) this.koFlashTimer = KO_FLASH_DURATION;
    this.knockbackGrace = 0.65;
    this.squashVel -= 4.2;
    this.releaseAllGrabs(false);
    this.setLimpDamping(true);
    this.impactCooldown = 0.65;
    // Directional launch away from attacker (or random dramatic spin if self-KO)
    let dx: number;
    let dz: number;
    if (knockDir && knockDir.lengthSq() > 1e-4) {
      const len = Math.hypot(knockDir.x, knockDir.z) || 1;
      dx = knockDir.x / len;
      dz = knockDir.z / len;
    } else {
      const randAng = Math.random() * Math.PI * 2;
      dx = Math.cos(randAng);
      dz = Math.sin(randAng);
    }
    // Right axis to tip head/torso sharply backward away from impact
    const rx = -dz;
    const rz = dx;
    this.torso.applyTorqueImpulse(
      { x: rx * 32.0, y: (Math.random() - 0.5) * 6.0, z: rz * 32.0 },
      true,
    );
    this.pelvis.applyImpulse({ x: dx * 36.0, y: 15.0, z: dz * 36.0 }, true);
    this.torso.applyImpulse({ x: dx * 52.0, y: 20.0, z: dz * 52.0 }, true);
    this.head.applyImpulse({ x: dx * 28.0, y: 11.0, z: dz * 28.0 }, true);
    if (attackerId && attackerId !== this.id) {
      this.markAttacker(attackerId);
    }
    if (!wasKO) {
      this.callbacks.onKO?.(this, attackerId ?? this.lastAttackerId);
    }
  }

  private setLimpDamping(limp: boolean): void {
    const bodyDamp = limp ? 0.9 : 2.2;
    const limbDamp = limp ? 0.9 : 3.0;
    this.pelvis.setAngularDamping(bodyDamp);
    this.torso.setAngularDamping(bodyDamp);
    this.head.setAngularDamping(limp ? 0.8 : 2.6);
    this.leftUpperArm.setAngularDamping(limbDamp);
    this.leftForearm.setAngularDamping(limbDamp);
    this.rightUpperArm.setAngularDamping(limbDamp);
    this.rightForearm.setAngularDamping(limbDamp);
    this.leftThigh.setAngularDamping(limbDamp);
    this.leftShin.setAngularDamping(limbDamp);
    this.rightThigh.setAngularDamping(limbDamp);
    this.rightShin.setAngularDamping(limbDamp);
  }

  /**
   * Computes a clamped quaternion PD torque impulse toward `targetQuat` in world space.
   */
  private applyOrientationPD(
    body: RAPIER.RigidBody,
    targetQuat: THREE.Quaternion,
    kp: number,
    kd: number,
    maxTorque: number,
    dt: number,
  ): void {
    const r = body.rotation();
    this.qCurr.set(r.x, r.y, r.z, r.w);
    this.qErr.copy(targetQuat).multiply(this.qCurr.invert());
    if (this.qErr.w < 0) {
      this.qErr.x = -this.qErr.x;
      this.qErr.y = -this.qErr.y;
      this.qErr.z = -this.qErr.z;
      this.qErr.w = -this.qErr.w;
    }
    const sinHalfSq = Math.max(0, 1 - this.qErr.w * this.qErr.w);
    const sinHalf = Math.sqrt(sinHalfSq);
    if (sinHalf > 1e-4) {
      const angle = 2 * Math.acos(clamp(this.qErr.w, -1, 1));
      const scale = angle / sinHalf;
      this.vErr.set(this.qErr.x * scale, this.qErr.y * scale, this.qErr.z * scale);
    } else {
      this.vErr.set(this.qErr.x * 2, this.qErr.y * 2, this.qErr.z * 2);
    }

    const w = body.angvel();
    let tx = this.vErr.x * kp - w.x * kd;
    let ty = this.vErr.y * kp - w.y * kd;
    let tz = this.vErr.z * kp - w.z * kd;

    const mag = Math.hypot(tx, ty, tz);
    if (mag > maxTorque) {
      const s = maxTorque / mag;
      tx *= s;
      ty *= s;
      tz *= s;
    }

    body.applyTorqueImpulse({ x: tx * dt, y: ty * dt, z: tz * dt }, true);
  }

  private composeYawPitchRoll(yaw: number, pitch: number, roll: number, out: THREE.Quaternion): void {
    this.qYaw.setFromAxisAngle(WORLD_UP, yaw);
    this.qPitch.setFromAxisAngle(LOCAL_X, pitch);
    this.qRoll.setFromAxisAngle(LOCAL_Z, roll);
    out.copy(this.qYaw).multiply(this.qPitch).multiply(this.qRoll);
  }

  private updateGroundCheck(): void {
    const p = this.pelvis.translation();
    const ray = new RAPIER.Ray({ x: p.x, y: p.y, z: p.z }, { x: 0, y: -1, z: 0 });
    const grabbedHandleL = this.leftGrab?.targetBodyHandle;
    const grabbedHandleR = this.rightGrab?.targetBodyHandle;
    const hit = this.physics.world.castRayAndGetNormal(
      ray,
      1.35,
      true,
      undefined,
      this.collisionGroups,
      undefined,
      undefined,
      (col) => {
        if (col.isSensor()) return false;
        const meta = this.physics.getColliderMeta(col.handle);
        if (!meta) return true;
        if (meta.ownerId === this.id) return false;
        if (meta.noGroundSupport) return false;
        // Never stand/spring off other ragdoll limbs or planks (prevents trampoline launches!)
        if (meta.kind === 'ragdoll' || meta.kind === 'plank') return false;
        // Never stand/spring off a body currently gripped by our own hands!
        const parent = col.parent();
        if (parent && (parent.handle === grabbedHandleL || parent.handle === grabbedHandleR)) {
          return false;
        }
        return true;
      },
    );
    const startsInsideArena =
      hit?.timeOfImpact === 0 && this.physics.getColliderMeta(hit.collider.handle)?.kind === 'arena';
    if (hit && (hit.normal.y > 0.65 || startsInsideArena)) {
      this.groundDist = hit.timeOfImpact;
      this.grounded = hit.timeOfImpact <= 1.16;
    } else {
      this.groundDist = 99;
      this.grounded = false;
    }
  }

  private getHandWorldAnchor(side: HandSide): THREE.Vector3 {
    const body = side === 'left' ? this.leftForearm : this.rightForearm;
    const t = body.translation();
    const r = body.rotation();
    this.qAux.set(r.x, r.y, r.z, r.w);
    return new THREE.Vector3(HAND_LOCAL_ANCHOR.x, HAND_LOCAL_ANCHOR.y, HAND_LOCAL_ANCHOR.z)
      .applyQuaternion(this.qAux)
      .add(new THREE.Vector3(t.x, t.y, t.z));
  }

  private tryAcquireGrab(side: HandSide): void {
    if ((side === 'left' ? this.leftGrab : this.rightGrab) !== null) return;
    if (this.koTimer > 0 || this.regrabLockout > 0) return;

    const sensor = side === 'left' ? this.leftHandSensor : this.rightHandSensor;
    const forearmCol = side === 'left' ? this.leftForearmCollider : this.rightForearmCollider;
    const forearmBody = side === 'left' ? this.leftForearm : this.rightForearm;
    const handPos = this.getHandWorldAnchor(side);

    let bestCol: RAPIER.Collider | null = null;
    let bestScore = Infinity;

    const consider = (otherCol: RAPIER.Collider) => {
      if (!otherCol.isValid() || otherCol.isSensor()) return;
      const colMeta = this.physics.getColliderMeta(otherCol.handle);
      if (colMeta?.ownerId === this.id) return;
      const parent = otherCol.parent();
      if (!parent || !parent.isValid()) return;
      const bMeta = this.physics.getBodyMeta(parent.handle);
      if (!bMeta) return;

      // Allow grabbing props, opponent limbs, bollards, OR the actual outer edge/rim when falling off!
      if (!bMeta.grabbable) {
        if (bMeta.kind === 'arena') {
          const hangingOffEdge =
            handPos.y < 0.05 &&
            (Math.abs(handPos.x) > ARENA_HALF_SIZE - 0.35 ||
              Math.abs(handPos.z) > ARENA_HALF_SIZE - 0.35);
          if (!hangingOffEdge) return;
        } else {
          return;
        }
      }

      const pt = otherCol.translation();
      const d = Math.hypot(pt.x - handPos.x, pt.y - handPos.y, pt.z - handPos.z);
      const isKO = bMeta.ownerId ? Boolean(this.callbacks.isOwnerKO?.(bMeta.ownerId)) : false;
      // Strongly favor KO'd opponents & live rivals over static geometry
      const bias = isKO ? -0.95 : bMeta.kind === 'ragdoll' ? -0.45 : bMeta.kind === 'crate' ? -0.25 : 0;
      const score = d + bias;
      if (score < bestScore) {
        bestScore = score;
        bestCol = otherCol;
      }
    };

    this.physics.world.intersectionPairsWith(sensor, consider);
    this.physics.world.contactPairsWith(forearmCol, consider);

    // Expanded proximity sphere around hand so lying KO'd opponents & low crates catch reliably!
    const broadShape = new RAPIER.Ball(0.46);
    this.physics.world.intersectionsWithShape(
      { x: handPos.x, y: handPos.y, z: handPos.z },
      { x: 0, y: 0, z: 0, w: 1 },
      broadShape,
      (col) => {
        const meta = this.physics.getColliderMeta(col.handle);
        if (!meta || meta.ownerId === this.id) return true;
        const isKO = meta.ownerId ? Boolean(this.callbacks.isOwnerKO?.(meta.ownerId)) : false;
        if (isKO || meta.kind === 'crate' || meta.kind === 'plank') {
          consider(col);
        }
        return true;
      },
      undefined,
      this.collisionGroups,
    );

    // Direct fallback check against the active low KO floor target if hand is close enough
    let targetBody: RAPIER.RigidBody | null = null;
    if (bestCol) {
      targetBody = (bestCol as RAPIER.Collider).parent();
    } else if (
      this.activeFloorTarget &&
      this.activeFloorTarget.isKO &&
      this.activeFloorTarget.body.isValid()
    ) {
      const tp = this.activeFloorTarget.body.translation();
      const d = Math.hypot(tp.x - handPos.x, tp.y - handPos.y, tp.z - handPos.z);
      if (d <= 0.62) {
        targetBody = this.activeFloorTarget.body;
      }
    }

    if (!targetBody || !targetBody.isValid()) return;

    // Skip grabbing static flat floor in the middle of a platform (only grab vertical sides / edges!)
    if (!targetBody.isDynamic()) {
      const bMetaCheck = this.physics.getBodyMeta(targetBody.handle);
      if (bMetaCheck?.kind === 'arena' && !bMetaCheck.grabbable) {
        const atOuterRim =
          handPos.y < 0.05 &&
          (Math.abs(handPos.x) > ARENA_HALF_SIZE - 0.35 ||
            Math.abs(handPos.z) > ARENA_HALF_SIZE - 0.35);
        if (!atOuterRim) return;
      }
    }

    const bMeta = this.physics.getBodyMeta(targetBody.handle);
    const tPos = targetBody.translation();
    const tRot = targetBody.rotation();
    this.qAux.set(tRot.x, tRot.y, tRot.z, tRot.w).invert();

    // Set anchor at the actual contact point (clamped modestly) so joint starts at ~0 error (zero solver explosion!)
    const dx = handPos.x - tPos.x;
    const dy = handPos.y - tPos.y;
    const dz = handPos.z - tPos.z;
    const dist = Math.hypot(dx, dy, dz);
    // For dynamic ragdoll parts, avoid giant snap errors by latching within realistic collider reach
    if (bMeta?.kind === 'ragdoll' && dist > 0.92) return;
    const maxOffset = bMeta?.kind === 'crate' ? 0.56 : bMeta?.kind === 'arena' ? 1.5 : 0.75;
    const scale = dist > maxOffset && dist > 1e-4 ? maxOffset / dist : 1.0;

    const localAnchor2 = new THREE.Vector3(dx * scale, dy * scale, dz * scale).applyQuaternion(this.qAux);

    const joint = this.physics.world.createImpulseJoint(
      RAPIER.JointData.spherical(HAND_LOCAL_ANCHOR, {
        x: localAnchor2.x,
        y: localAnchor2.y,
        z: localAnchor2.z,
      }),
      forearmBody,
      targetBody,
      true,
    );
    joint.setContactsEnabled(false);

    const state: GrabState = {
      side,
      joint,
      targetBody,
      targetBodyHandle: targetBody.handle,
      targetOwnerId: bMeta?.ownerId,
      targetIsDynamic: targetBody.isDynamic(),
      targetMass: targetBody.mass(),
      grabTime: 0,
    };

    if (side === 'left') this.leftGrab = state;
    else this.rightGrab = state;

    // Gentle upward pop scaled by actual target mass so light limbs never rocket!
    if (bMeta?.ownerId && this.callbacks.isOwnerKO?.(bMeta.ownerId) && targetBody.isDynamic()) {
      targetBody.applyImpulse({ x: 0, y: Math.min(targetBody.mass() * 1.4, 6.0), z: 0 }, true);
    }

    this.callbacks.onGrab?.(this, bMeta?.ownerId);
  }

  public releaseGrab(side: HandSide, applyThrow: boolean): void {
    const g = side === 'left' ? this.leftGrab : this.rightGrab;
    if (!g) return;
    if (side === 'left') this.leftGrab = null;
    else this.rightGrab = null;

    this.physics.safeRemoveJoint(g.joint, true);

    if (applyThrow && g.targetIsDynamic && g.targetBody.isValid()) {
      const fwdX = -Math.sin(this.facingYaw);
      const fwdZ = -Math.cos(this.facingYaw);
      const handVel = (side === 'left' ? this.leftForearm : this.rightForearm).linvel();
      const impulseScale = clamp(g.targetMass * 0.75, 1.5, 9.5);
      g.targetBody.applyImpulse(
        {
          x: fwdX * impulseScale * 0.65 + clamp(handVel.x * 0.4, -3, 3),
          y: impulseScale * 0.42,
          z: fwdZ * impulseScale * 0.65 + clamp(handVel.z * 0.4, -3, 3),
        },
        true,
      );
    }
  }

  public fixedUpdate(input: RagdollInput, dt = FIXED_DT): void {
    if (this.isOut) return;
    this.updateIgnoredCharacterCollisions(dt);

    if (this.spawnGraceTimer > 0) this.spawnGraceTimer -= dt;
    if (this.jumpCooldown > 0) this.jumpCooldown -= dt;
    if (this.headbuttCooldown > 0) this.headbuttCooldown -= dt;
    if (this.punchLeftCooldown > 0) this.punchLeftCooldown -= dt;
    if (this.punchRightCooldown > 0) this.punchRightCooldown -= dt;
    if (this.impactCooldown > 0) this.impactCooldown -= dt;
    if (this.koFlashTimer > 0) this.koFlashTimer -= dt;
    if (this.lastAttackerTimer > 0) {
      this.lastAttackerTimer -= dt;
      if (this.lastAttackerTimer <= 0) this.lastAttackerId = undefined;
    }
    if (this.specialCooldown > 0) this.specialCooldown = Math.max(0, this.specialCooldown - dt);
    if (this.specialAnimTimer > 0) this.specialAnimTimer = Math.max(0, this.specialAnimTimer - dt);
    if (this.pendingSpecial) {
      this.pendingSpecialDelay -= dt;
      if (this.pendingSpecialDelay <= 0) {
        const power = this.pendingSpecial;
        this.pendingSpecial = null;
        if (power === 'arrowShot') {
          this.leftForearm.applyImpulse({ x: this.vFwd.x * 15, y: 2.2, z: this.vFwd.z * 15 }, true);
          this.rightForearm.applyImpulse({ x: this.vFwd.x * 15, y: 2.2, z: this.vFwd.z * 15 }, true);
          this.torso.applyTorqueImpulse({ x: this.vRight.x * 7, y: 0, z: this.vRight.z * 7 }, true);
        }
        this.callbacks.onSpecial?.(this, power);
      }
    }

    if (this.attackActiveTimer > 0) {
      this.attackActiveTimer -= dt;
      if (this.attackActiveTimer <= 0) {
        this.attackType = 'none';
        this.attackHitIds.clear();
      }
    }

    // Validate grab joints still point to live bodies
    if (this.leftGrab && (!this.leftGrab.joint.isValid() || !this.leftGrab.targetBody.isValid())) {
      this.leftGrab = null;
    }
    if (this.rightGrab && (!this.rightGrab.joint.isValid() || !this.rightGrab.targetBody.isValid())) {
      this.rightGrab = null;
    }

    this.updateGroundCheck();

    // Update KO countdown + smooth get-up recovery ramp
    if (this.koTimer > 0) {
      this.koTimer -= dt;
      if (this.koTimer <= 0) {
        this.koTimer = 0;
        this.recoveryTimer = 0.55;
        this.setLimpDamping(false);
      }
      // Completely limp when KO'd — no upright PD, no locomotion, no grabbing!
      this.wasGrounded = this.grounded;
      this.prevPelvisVy = this.pelvis.linvel().y;
      return;
    }

    this.animTime += dt;
    this.idlePhase += dt * 3.1;
    if (this.recoveryTimer > 0) this.recoveryTimer = Math.max(0, this.recoveryTimer - dt);
    if (this.landSquashTimer > 0) this.landSquashTimer = Math.max(0, this.landSquashTimer - dt);
    if (this.jumpStretchTimer > 0) this.jumpStretchTimer = Math.max(0, this.jumpStretchTimer - dt);
    if (this.knockbackGrace > 0) this.knockbackGrace = Math.max(0, this.knockbackGrace - dt);
    if (this.regrabLockout > 0) this.regrabLockout = Math.max(0, this.regrabLockout - dt);
    if (this.throwAnimTimer > 0) this.throwAnimTimer = Math.max(0, this.throwAnimTimer - dt);
    if (this.dodgeCooldown > 0) this.dodgeCooldown = Math.max(0, this.dodgeCooldown - dt);
    if (this.perfectDodgeCooldown > 0) this.perfectDodgeCooldown = Math.max(0, this.perfectDodgeCooldown - dt);
    if (this.dodgeTimer > 0) {
      this.dodgeTimer = Math.max(0, this.dodgeTimer - dt);
      this.dodgeTrailTimer -= dt;
      if (this.dodgeTrailTimer <= 0) {
        this.dodgeTrailTimer = 0.062;
        this.callbacks.onDodgeTrail?.(this);
      }
    }
    if (this.specialDashTimer > 0) {
      this.specialDashTimer = Math.max(0, this.specialDashTimer - dt);
    }

    // Smoothstep get-up blend (0.2 -> 1.0 over 0.55s) so recovering fighters heave upright organically
    const recFrac = 1 - this.recoveryTimer / 0.55;
    const recoveryBlend = this.recoveryTimer > 0 ? 0.22 + 0.78 * (recFrac * recFrac * (3 - 2 * recFrac)) : 1.0;

    // Detect landing impact for squash-and-stretch + dust puff
    const pelvisVelNow = this.pelvis.linvel();
    const speedNow = Math.hypot(pelvisVelNow.x, pelvisVelNow.z);
    if (!this.wasGrounded && this.grounded && this.prevPelvisVy < -3.2) {
      const intensity = clamp((-this.prevPelvisVy - 2.5) / 8.5, 0.3, 1.0);
      this.landSquashTimer = 0.2;
      this.squashVel -= 3.6 * intensity;
      this.callbacks.onLand?.(this.getPosition(), intensity);
    }
    this.wasGrounded = this.grounded;
    this.prevPelvisVy = pelvisVelNow.y;
    this.lastSpeed = speedNow;

    // Forward/Right vectors derived from facing yaw + turn-bank rate
    const moveMag = Math.hypot(input.moveX, input.moveZ);
    const nx = moveMag > 1e-3 ? input.moveX / Math.max(1, moveMag) : 0;
    const nz = moveMag > 1e-3 ? input.moveZ / Math.max(1, moveMag) : 0;

    // ─── Dodge Dash / Evade Roll (breaks grabs, grants i-frames, crisp burst!) ───
    if (input.dodge && this.dodgeCooldown <= 0 && this.dodgeTimer <= 0) {
      const dx = moveMag > 0.12 ? nx : -Math.sin(this.facingYaw);
      const dz = moveMag > 0.12 ? nz : -Math.cos(this.facingYaw);
      this.dodgeDirX = dx;
      this.dodgeDirZ = dz;
      const fwdX = -Math.sin(this.facingYaw);
      const fwdZ = -Math.cos(this.facingYaw);
      const rightX = Math.cos(this.facingYaw);
      const rightZ = -Math.sin(this.facingYaw);
      this.dodgeLocalFwd = clamp(dx * fwdX + dz * fwdZ, -1, 1);
      this.dodgeLocalSide = clamp(dx * rightX + dz * rightZ, -1, 1);

      this.releaseAllGrabs(false);
      this.dodgeTimer = 0.28;
      this.specialDashTimer = 0;
      this.dodgeCooldown = 0.72;
      this.dodgeTrailTimer = 0.015;
      this.knockbackGrace = 0.3;
      this.attackActiveTimer = 0;
      this.attackType = 'none';
      this.squashVel += 3.4;

      const dashSpeed = this.grounded ? 9.6 : 7.8;
      const hopVy = this.grounded ? 2.45 : 1.3;
      for (const entry of this.parts.values()) {
        const cv = entry.body.linvel();
        entry.body.setLinvel(
          { x: dx * dashSpeed, y: Math.max(cv.y * 0.3, hopVy), z: dz * dashSpeed },
          true,
        );
      }
      this.grounded = false;
      this.callbacks.onDodge?.(this, new THREE.Vector3(dx, 0, dz));
      this.callbacks.onDodgeTrail?.(this);
    }

    if (moveMag > 0.08 && this.dodgeTimer <= 0) {
      const targetYaw = Math.atan2(-nx, -nz);
      this.facingYaw = lerpAngle(this.facingYaw, targetYaw, 1 - Math.exp(-10.0 * dt));
    } else if ((input.grabLeft || input.grabRight) && input.aimYaw !== null && input.aimYaw !== undefined) {
      this.facingYaw = lerpAngle(this.facingYaw, input.aimYaw, 1 - Math.exp(-6.5 * dt));
    }

    const rawTurnRate = normalizeAngle(this.facingYaw - this.prevFacingYaw) / Math.max(dt, 1e-3);
    this.turnRate += (clamp(rawTurnRate, -8, 8) - this.turnRate) * (1 - Math.exp(-10 * dt));
    this.prevFacingYaw = this.facingYaw;

    this.vFwd.set(-Math.sin(this.facingYaw), 0, -Math.cos(this.facingYaw));
    this.vRight.set(Math.cos(this.facingYaw), 0, -Math.sin(this.facingYaw));

    if (input.special && this.specialCooldown <= 0) {
      this.activateSpecial(moveMag, nx, nz);
    }

    const isMoving = moveMag > 0.08;
    const liftActive = input.lift && this.isGrabbingAny();
    const wantAnyGrab = input.grabLeft || input.grabRight;

    // Look for a nearby KO'd fighter (or low crate) on the floor when trying to grab!
    const needFloorReach =
      wantAnyGrab &&
      !liftActive &&
      ((input.grabLeft && !this.leftGrab) || (input.grabRight && !this.rightGrab));
    this.activeFloorTarget = needFloorReach ? (this.callbacks.getFloorGrabTarget?.(this) ?? null) : null;
    const crouchTarget = this.activeFloorTarget ? (this.activeFloorTarget.isKO ? 1.0 : 0.65) : 0.0;
    this.crouchBlend += (crouchTarget - this.crouchBlend) * (1 - Math.exp(-13 * dt));

    // Smooth cross-fade blends between idle / walk / run / airborne so limbs never pop!
    const moveTarget = isMoving ? 1.0 : 0.0;
    this.moveBlend += (moveTarget - this.moveBlend) * (1 - Math.exp(-12.5 * dt));
    const airTarget = !this.grounded ? 1.0 : 0.0;
    this.airBlend += (airTarget - this.airBlend) * (1 - Math.exp(-14.0 * dt));
    const mb = this.moveBlend;

    const runTarget = isMoving ? clamp((speedNow - 1.1) / 3.0, 0.2, 1.0) : 0;
    this.runBlend += (runTarget - this.runBlend) * (1 - Math.exp(-9.0 * dt));
    const rf = this.runBlend;

    // ─── Hip Support Spring (bouncy run hop, breathing idle, floor-grab crouch, landing dip) ───
    const breathSin = Math.sin(this.idlePhase);
    const runBounce = this.grounded
      ? Math.abs(Math.sin(this.walkPhase)) * (0.06 + 0.055 * rf) * mb -
        0.025 * rf * mb +
        breathSin * 0.014 * (1 - mb)
      : 0;
    const landDip = this.landSquashTimer > 0 ? -0.14 * (this.landSquashTimer / 0.2) : 0;
    const grabCrouchDip = -0.34 * this.crouchBlend;
    const pelvisUp = this.vErr.set(0, 1, 0);
    const pr = this.pelvis.rotation();
    this.qCurr.set(pr.x, pr.y, pr.z, pr.w);
    pelvisUp.applyQuaternion(this.qCurr);
    const uprightFactor = clamp((pelvisUp.y + 0.3) / 1.3, 0.35, 1.0);
    if (this.grounded) {
      const targetHeight = Math.max(0.42, 0.6 + runBounce + landDip + grabCrouchDip);
      const err = clamp(targetHeight - this.groundDist, -0.45, 0.48);
      // Scale off gently as pelvis already rises so jump + support spring never stack into a sky launch!
      const riseDamp = pelvisVelNow.y > 1.2 ? Math.max(0, 1 - (pelvisVelNow.y - 1.2) * 0.65) : 1.0;
      const supportForce = clamp((err * 2800 - pelvisVelNow.y * 195) * uprightFactor * recoveryBlend * riseDamp, 0, 680);
      this.pelvis.applyImpulse({ x: 0, y: supportForce * dt, z: 0 }, true);
    }

    // ─── PD Upright Balance Torque (smoothly blended walk/run twist, bank, idle breath) ───
    const walkSin = Math.sin(this.walkPhase) * mb;
    const walkCos = Math.cos(this.walkPhase) * mb;
    const airFalling = !this.grounded && pelvisVelNow.y < -0.9;
    const airRising = !this.grounded && pelvisVelNow.y >= -0.9;

    const leanForward = (-0.02 - breathSin * 0.02) * (1 - mb) + (-0.12 - 0.13 * rf) * mb;
    const crouchBend = -0.46 * this.crouchBlend;
    const liftLeanBack = liftActive ? 0.24 : 0;
    const turnBank = clamp(this.turnRate * (0.032 + 0.015 * rf), -0.22, 0.22);
    const waddleRoll = walkCos * (0.095 + 0.05 * rf) + Math.sin(this.idlePhase * 0.5) * 0.024 * (1 - mb);
    const grappleTug = this.isGrabbingAny() ? Math.sin(this.animTime * 9.5) * 0.05 : 0;
    const groggyWobble = this.recoveryTimer > 0 ? Math.sin(this.animTime * 12) * 0.15 * (this.recoveryTimer / 0.55) : 0;

    // Counter-rotating hip/shoulder yaw twist (smoothly decays to 0 on stop!)
    const walkHipTwist = -walkSin * (0.14 + 0.11 * rf);
    const punchTwist =
      this.attackType === 'punchLeft' ? -0.34 : this.attackType === 'punchRight' ? 0.34 : 0;
    const walkTorsoTwist = walkSin * (0.2 + 0.18 * rf) + Math.sin(this.idlePhase * 0.5) * 0.028 * (1 - mb);

    // Pelvis upright target (-pitch leans forward toward -Z; sharp dive/bank during Dodge!)
    const dodging = this.dodgeTimer > 0;
    const dodgeEnv = dodging ? Math.sin((this.dodgeTimer / 0.28) * Math.PI) : 0;
    const dodgePitch = -this.dodgeLocalFwd * 0.56 * dodgeEnv;
    const dodgeRoll = -this.dodgeLocalSide * 0.68 * dodgeEnv;

    this.composeYawPitchRoll(
      this.facingYaw + walkHipTwist,
      leanForward * 0.4 + crouchBend * 0.5 + liftLeanBack * 0.22 + dodgePitch * 0.65 + (this.landSquashTimer > 0 ? -0.12 : 0),
      waddleRoll + turnBank * 0.6 + groggyWobble * 0.4 + dodgeRoll * 0.65,
      this.qTarget,
    );
    this.applyOrientationPD(this.pelvis, this.qTarget, 140 * recoveryBlend, 19, 265, dt);

    // Torso upright target (-pitch leans forward toward -Z)
    const torsoPitch =
      leanForward +
      crouchBend +
      liftLeanBack +
      grappleTug +
      dodgePitch +
      (this.attackType === 'headbutt' ? -0.52 : 0) +
      (this.landSquashTimer > 0 ? -0.22 : 0);
    this.composeYawPitchRoll(
      this.facingYaw + walkTorsoTwist + punchTwist,
      torsoPitch,
      -waddleRoll * 0.85 + turnBank + groggyWobble + dodgeRoll,
      this.qTarget,
    );
    this.applyOrientationPD(this.torso, this.qTarget, 175 * recoveryBlend, 22, 295, dt);

    // Keep steering slightly during dodge so dash carries smoothly forward
    if (dodging) {
      const pv = this.pelvis.linvel();
      const targetS = 9.0 - (1 - this.dodgeTimer / 0.28) * 2.5;
      const curAlong = pv.x * this.dodgeDirX + pv.z * this.dodgeDirZ;
      if (curAlong < targetS) {
        const push = (targetS - curAlong) * 18;
        this.pelvis.applyImpulse({ x: this.dodgeDirX * push * dt, y: 0, z: this.dodgeDirZ * push * dt }, true);
        this.torso.applyImpulse({ x: this.dodgeDirX * push * 0.6 * dt, y: 0, z: this.dodgeDirZ * push * 0.6 * dt }, true);
      }
    }

    // Head upright + look-ahead while running or look-down while reaching for KO'd foe
    const headPitch =
      this.attackType === 'headbutt'
        ? -0.78
        : this.crouchBlend > 0.15
          ? -0.36 * this.crouchBlend
          : liftActive
            ? 0.24
            : leanForward * 0.3 + 0.14 * rf - breathSin * 0.035;
    this.composeYawPitchRoll(
      this.facingYaw + walkTorsoTwist * 0.4 + punchTwist * 0.3,
      headPitch,
      groggyWobble * 1.4,
      this.qTarget,
    );
    this.applyOrientationPD(this.head, this.qTarget, 48 * recoveryBlend, 6.5, 92, dt);

    // ─── Grounded Anti-Slip Traction & Braking across full body (eliminates icy skating!) ───
    if (this.grounded && this.knockbackGrace <= 0) {
      if (!isMoving) {
        // Crisp planted stop across all parts so trailing limbs don't drag the body like skates!
        const brake = clamp(15.0 * dt, 0, 0.42);
        const keep = 1 - brake;
        for (const entry of this.parts.values()) {
          const v = entry.body.linvel();
          entry.body.setLinvel({ x: v.x * keep, y: v.y, z: v.z * keep }, true);
        }
      } else {
        // Cancel lateral drift perpendicular to desired move direction across all parts for snappy cuts!
        const grip = clamp(13.5 * dt, 0, 0.4);
        for (const entry of this.parts.values()) {
          const v = entry.body.linvel();
          const along = v.x * nx + v.z * nz;
          const latX = v.x - nx * along;
          const latZ = v.z - nz * along;
          entry.body.setLinvel({ x: v.x - latX * grip, y: v.y, z: v.z - latZ * grip }, true);
        }
      }
    }

    // ─── Locomotion (horizontal force + full running cadence & footstep puffs) ───
    if (isMoving) {
      const speedCap = this.grounded ? 5.55 : 3.35;
      const moveFactor = this.grounded ? 1.0 : 0.42;
      // Extra bite when accelerating from standstill or reversing direction
      const forwardDot = speedNow > 0.4 ? (pelvisVelNow.x * nx + pelvisVelNow.z * nz) / speedNow : 1;
      const accelBoost = this.grounded && forwardDot < 0.25 ? 1.38 : 1.0;
      const gain = speedNow < speedCap ? 1.0 : Math.max(0.12, 1 - (speedNow - speedCap) * 0.7);
      const totalForce = (500 + 40 * rf) * moveFactor * accelBoost * gain * Math.min(1, moveMag);

      this.pelvis.applyImpulse(
        { x: nx * totalForce * 0.68 * dt, y: 0, z: nz * totalForce * 0.68 * dt },
        true,
      );
      this.torso.applyImpulse(
        { x: nx * totalForce * 0.32 * dt, y: 0, z: nz * totalForce * 0.32 * dt },
        true,
      );

      if (this.grounded) {
        const strideLength = 2.2 + 0.8 * rf;
        const gaitSpeed = Math.max(speedNow, 0.65);
        this.walkPhase += (Math.PI * 2 * gaitSpeed / strideLength) * dt;
        const stepIdx = Math.floor(this.walkPhase / Math.PI);
        if (stepIdx !== this.prevStepIdx) {
          this.prevStepIdx = stepIdx;
          this.callbacks.onFootstep?.(this.getPosition(), clamp(0.45 + 0.55 * rf, 0.4, 1.0));
        }
      }
    } else {
      this.prevStepIdx = Math.floor(this.walkPhase / Math.PI);
    }

    // ─── Smooth Procedural Leg Pose (no hard pops or infinite-slope knee twitches!) ───
    // 1. Ready idle stance
    const stanceBob = breathSin * 0.035;
    let lThigh = 0.08 + stanceBob;
    let rThigh = -0.05 + stanceBob;
    let lKnee = -0.12 - Math.max(0, stanceBob) * 0.6;
    let rKnee = -0.09 - Math.max(0, stanceBob) * 0.6;

    // 2. Smoothly blend in running stride (pure sinusoidal C1-smooth bends!)
    if (mb > 0.005) {
      const lSwing = Math.sin(this.walkPhase);
      const rSwing = -lSwing;
      const strideAmp = (0.86 + 0.46 * rf) * 0.52;
      const strideOffset = (0.16 + 0.18 * rf) * 0.55;
      const runLT = lSwing * strideAmp + strideOffset;
      const runRT = rSwing * strideAmp + strideOffset;
      // Smooth squared-sine lift bends (zero derivative kink at swing crossing!)
      const lFwdPos = Math.max(0, lSwing);
      const lBackPos = Math.max(0, -lSwing);
      const rFwdPos = Math.max(0, rSwing);
      const rBackPos = Math.max(0, -rSwing);
      const runLK = -(lFwdPos * lFwdPos * (0.48 + 0.18 * rf) + lBackPos * lBackPos * 0.55 * rf) - 0.06;
      const runRK = -(rFwdPos * rFwdPos * (0.48 + 0.18 * rf) + rBackPos * rBackPos * 0.55 * rf) - 0.06;
      lThigh += (runLT - lThigh) * mb;
      rThigh += (runRT - rThigh) * mb;
      lKnee += (runLK - lKnee) * mb;
      rKnee += (runRK - rKnee) * mb;
    }

    // 3. Crouch-down for KO floor pickup
    if (this.crouchBlend > 0.05) {
      const cb = this.crouchBlend;
      lThigh += (0.52 - lThigh) * cb;
      rThigh += (0.44 - rThigh) * cb;
      lKnee += (-0.95 - lKnee) * cb;
      rKnee += (-0.85 - rKnee) * cb;
    }

    // 4. Landing crouch dip
    if (this.landSquashTimer > 0) {
      const ld = this.landSquashTimer / 0.2;
      lThigh += (0.36 - lThigh) * ld * 0.75;
      rThigh += (0.36 - rThigh) * ld * 0.75;
      lKnee += (-0.68 - lKnee) * ld * 0.75;
      rKnee += (-0.68 - rKnee) * ld * 0.75;
    }

    // 5. Smoothly cross-fade airborne jump tuck / mid-fall scramble (or sleek dodge tuck!)
    if (dodging) {
      lThigh += (0.72 - lThigh) * dodgeEnv;
      rThigh += (0.58 - rThigh) * dodgeEnv;
      lKnee += (-1.22 - lKnee) * dodgeEnv;
      rKnee += (-1.08 - rKnee) * dodgeEnv;
    } else if (this.airBlend > 0.005) {
      const ab = this.airBlend;
      const scramble = Math.sin(this.animTime * 15);
      const airLT = airRising ? 0.6 : 0.28 + scramble * 0.5;
      const airRT = airRising ? 0.32 : 0.28 - scramble * 0.5;
      const airLK = airRising ? -1.05 : -0.52 - Math.max(0, scramble) * 0.58;
      const airRK = airRising ? -0.78 : -0.52 - Math.max(0, -scramble) * 0.58;
      lThigh += (airLT - lThigh) * ab;
      rThigh += (airRT - rThigh) * ab;
      lKnee += (airLK - lKnee) * ab;
      rKnee += (airRK - rKnee) * ab;
    }

    const legKpScale = 1 + 0.48 * rf * mb;
    this.composeYawPitchRoll(this.facingYaw, lThigh, 0.045, this.qTarget);
    this.applyOrientationPD(this.leftThigh, this.qTarget, 44 * legKpScale * recoveryBlend, 5.8, 118, dt);
    this.composeYawPitchRoll(this.facingYaw, rThigh, -0.045, this.qTarget);
    this.applyOrientationPD(this.rightThigh, this.qTarget, 44 * legKpScale * recoveryBlend, 5.8, 118, dt);

    this.composeYawPitchRoll(this.facingYaw, lThigh + lKnee, 0, this.qTarget);
    this.applyOrientationPD(this.leftShin, this.qTarget, 32 * legKpScale * recoveryBlend, 4.2, 92, dt);
    this.composeYawPitchRoll(this.facingYaw, rThigh + rKnee, 0, this.qTarget);
    this.applyOrientationPD(this.rightShin, this.qTarget, 32 * legKpScale * recoveryBlend, 4.2, 92, dt);

    // ─── Jump (with stretch pulse!) ───
    if (input.jump && this.grounded && this.jumpCooldown <= 0) {
      this.pelvis.applyImpulse({ x: 0, y: 118, z: 0 }, true);
      this.torso.applyImpulse({ x: 0, y: 138, z: 0 }, true);
      this.head.applyImpulse({ x: 0, y: 36, z: 0 }, true);
      this.jumpCooldown = 0.45;
      this.jumpStretchTimer = 0.22;
      this.squashVel += 3.2;
      this.grounded = false;
      this.callbacks.onJump?.(this.getPosition());
    }

    // ─── Independent Arm Poses, Grabbing & Lifting ───
    this.updateArm('left', input.grabLeft, input.lift, walkSin, isMoving, airFalling, airRising, dt);
    this.updateArm('right', input.grabRight, input.lift, -walkSin, isMoving, airFalling, airRising, dt);

    // ─── Holding KO'd opponent: gentle mass-scaled floor-lift assist (never rockets light limbs!) ───
    if (!input.lift && this.isGrabbingAny() && this.grounded) {
      const liftedKO = new Set<string>();
      for (const grab of [this.leftGrab, this.rightGrab]) {
        if (!grab || !grab.targetOwnerId || !grab.targetIsDynamic || !grab.targetBody.isValid()) continue;
        if (!this.callbacks.isOwnerKO?.(grab.targetOwnerId)) continue;
        const tp = grab.targetBody.translation();
        if (tp.y < 0.72 && !liftedKO.has(grab.targetOwnerId)) {
          liftedKO.add(grab.targetOwnerId);
          const liftErr = clamp(0.75 - tp.y, 0, 0.45);
          const vy = grab.targetBody.linvel().y;
          const m = clamp(grab.targetMass, 1.8, 12);
          // Scale force strictly by target mass & clamp max upward speed so forearms/heads never launch!
          const pullY = clamp(m * 11.5 + liftErr * m * 16 - vy * m * 6.5, 0, m * 18);
          grab.targetBody.applyImpulse({ x: 0, y: pullY * dt, z: 0 }, true);
          this.pelvis.applyImpulse({ x: 0, y: -pullY * 0.45 * dt, z: 0 }, true);
        }
      }
    }

    // Shift Lift boost while grabbing (deduplicated per target body so two-hand grabs don't double-launch!)
    if (input.lift && this.isGrabbingAny()) {
      const liftedOwners = new Set<string>();
      const liftedBodies = new Set<number>();
      const liftGroundScale = this.grounded ? 1.0 : 0.1;

      for (const grab of [this.leftGrab, this.rightGrab]) {
        if (!grab) continue;
        if (grab.targetIsDynamic && grab.targetBody.isValid()) {
          if (grab.targetOwnerId) {
            if (!liftedOwners.has(grab.targetOwnerId)) {
              liftedOwners.add(grab.targetOwnerId);
              if (this.grounded) {
                const m = clamp(grab.targetMass, 1.8, 12);
                const vy = grab.targetBody.linvel().y;
                const limbLift = clamp(m * 12 - vy * m * 5, 0, m * 16);
                grab.targetBody.applyImpulse({ x: 0, y: limbLift * dt, z: 0 }, true);
                this.callbacks.onLiftOwner?.(this, grab.targetOwnerId, dt);
              }
            }
          } else if (!liftedBodies.has(grab.targetBodyHandle)) {
            liftedBodies.add(grab.targetBodyHandle);
            const tPos = grab.targetBody.translation();
            const tVel = grab.targetBody.linvel();
            const crateTargetY = Math.min(this.torso.translation().y + 0.95, 2.25);
            const targetWeight = grab.targetMass * 12.5;
            const heightErr = clamp(crateTargetY - tPos.y, -0.8, 1.3);
            const hoistForce =
              clamp(targetWeight + heightErr * 155 - tVel.y * 32, -40, targetWeight + 125) * liftGroundScale;
            grab.targetBody.applyImpulse({ x: 0, y: hoistForce * dt, z: 0 }, true);
            if (hoistForce > 0 && this.grounded) {
              this.pelvis.applyImpulse({ x: 0, y: -hoistForce * 0.52 * dt, z: 0 }, true);
            }
          }
        } else if (!liftedBodies.has(grab.targetBodyHandle)) {
          liftedBodies.add(grab.targetBodyHandle);
          // Grabbed a fixed arena ledge or bollard -> gently pull yourself UP to climb (capped near bollard top!)
          const pVy = this.pelvis.linvel().y;
          const handAnchorY = this.getHandWorldAnchor(grab.side).y;
          if (pVy < 2.6 && this.pelvis.translation().y < handAnchorY + 0.35) {
            this.pelvis.applyImpulse({ x: 0, y: 195 * dt, z: 0 }, true);
            this.torso.applyImpulse({ x: 0, y: 185 * dt, z: 0 }, true);
          }
        }
      }
    }

    // ─── Safety anti-launch velocity dampener (prevents physics depenetration/joint spikes) ───
    const pvAfter = this.pelvis.linvel();
    if (pvAfter.y > 10.5) {
      const s = 10.5 / pvAfter.y;
      for (const entry of this.parts.values()) {
        const v = entry.body.linvel();
        if (v.y > 10.5) {
          entry.body.setLinvel({ x: v.x, y: v.y * s, z: v.z }, true);
        }
      }
    }

    // ─── Dedicated Throw Action (G): yeet grabbed opponent or crate cleanly forward! ───
    if (input.throw && this.hasDynamicGrab()) {
      const thrownOwners = new Set<string>();
      const thrownBodies: Array<{ ownerId?: string; body?: RAPIER.RigidBody }> = [];
      const seenHandles = new Set<number>();

      for (const grab of [this.leftGrab, this.rightGrab]) {
        if (!grab || !grab.targetIsDynamic || !grab.targetBody.isValid()) continue;
        if (grab.targetOwnerId) {
          if (!thrownOwners.has(grab.targetOwnerId)) {
            thrownOwners.add(grab.targetOwnerId);
            thrownBodies.push({ ownerId: grab.targetOwnerId });
          }
        } else if (!seenHandles.has(grab.targetBodyHandle)) {
          seenHandles.add(grab.targetBodyHandle);
          thrownBodies.push({ body: grab.targetBody });
        }
      }

      if (thrownBodies.length > 0) {
        const dir = new THREE.Vector3(this.vFwd.x, 0, this.vFwd.z);
        const tp = this.torso.translation();
        const launchOrigin = new THREE.Vector3(
          tp.x + dir.x * 0.65,
          tp.y + 0.35,
          tp.z + dir.z * 0.65,
        );

        this.releaseAllGrabs(false);
        this.regrabLockout = 0.36;
        this.throwAnimTimer = 0.28;
        this.squashVel += 3.0;
        // Weighty heave follow-through on thrower
        this.torso.applyTorqueImpulse({ x: -this.vRight.x * 16, y: 0, z: -this.vRight.z * 16 }, true);
        this.pelvis.applyImpulse({ x: -dir.x * 10, y: 0, z: -dir.z * 10 }, true);

        for (const item of thrownBodies) {
          this.callbacks.onThrow?.(this, launchOrigin, dir.clone(), item.ownerId, item.body);
        }
      }
    }

    // ─── Punch (quick tap) & Headbutt (E) ───
    if (input.punchLeft && this.punchLeftCooldown <= 0) {
      this.firePunch('left');
    }
    if (input.punchRight && this.punchRightCooldown <= 0) {
      this.firePunch('right');
    }
    if (input.headbutt && this.headbuttCooldown <= 0) {
      this.fireHeadbutt();
    }
  }

  private updateArm(
    side: HandSide,
    wantGrab: boolean,
    lift: boolean,
    swing: number,
    isMoving: boolean,
    airFalling: boolean,
    airRising: boolean,
    dt: number,
  ): void {
    const upper = side === 'left' ? this.leftUpperArm : this.rightUpperArm;
    const fore = side === 'left' ? this.leftForearm : this.rightForearm;
    const sign = side === 'left' ? -1 : 1;

    if (wantGrab && this.regrabLockout <= 0) {
      const activeGrab = side === 'left' ? this.leftGrab : this.rightGrab;
      const sway = activeGrab ? Math.sin(this.animTime * 9.0 + sign) * 0.08 : 0;

      // Dynamically aim arm downward onto KO'd opponents or low crates on the floor!
      let upperPitch = (lift ? 2.28 : 1.48) + sway;
      let forePitch = (lift ? 2.55 : 1.62) + sway * 1.2;
      let inwardYaw = this.facingYaw - sign * (activeGrab ? 0.28 : 0.2);

      const ft = !activeGrab && !lift ? this.activeFloorTarget : null;
      if (ft && ft.body.isValid()) {
        const tp = ft.pos;
        const hp = this.torso.translation();
        const horiz = Math.max(0.2, Math.hypot(tp.x - hp.x, tp.z - hp.z));
        const dy = tp.y - (hp.y + 0.1); // negative when target lies below shoulder
        // 0 = straight down, +1.57 = horizontal forward
        const aimPitch = clamp(Math.PI * 0.5 + Math.atan2(dy, horiz), 0.35, 1.42);
        upperPitch = aimPitch;
        forePitch = clamp(aimPitch + 0.14, 0.45, 1.55);
        inwardYaw = Math.atan2(-(tp.x - hp.x), -(tp.z - hp.z)) - sign * 0.08;
      }

      this.composeYawPitchRoll(inwardYaw, upperPitch, sign * (lift ? 0.14 : 0.1), this.qTarget);
      this.applyOrientationPD(upper, this.qTarget, 30, 3.8, 70, dt);
      this.composeYawPitchRoll(inwardYaw, forePitch, 0, this.qTarget);
      this.applyOrientationPD(fore, this.qTarget, 22, 3.0, 52, dt);

      if (!activeGrab) {
        if (ft && ft.body.isValid()) {
          // Magnetic reach directly onto the KO'd opponent or low crate!
          const handPos = this.getHandWorldAnchor(side);
          const tx = ft.pos.x - handPos.x;
          const ty = ft.pos.y - handPos.y;
          const tz = ft.pos.z - handPos.z;
          const d = Math.max(0.05, Math.hypot(tx, ty, tz));
          const pull = ft.isKO ? 68 : 42;
          fore.applyImpulse(
            { x: (tx / d) * pull * dt, y: (ty / d) * pull * dt, z: (tz / d) * pull * dt },
            true,
          );
          upper.applyImpulse(
            { x: (tx / d) * pull * 0.45 * dt, y: (ty / d) * pull * 0.45 * dt, z: (tz / d) * pull * 0.45 * dt },
            true,
          );
        } else {
          const reach = lift ? 18 : 26;
          fore.applyImpulse(
            { x: this.vFwd.x * reach * dt, y: (lift ? 28 : 4) * dt, z: this.vFwd.z * reach * dt },
            true,
          );
        }
        this.tryAcquireGrab(side);
      } else {
        activeGrab.grabTime += dt;
      }
      return;
    }

    // Release grab immediately if held
    if ((side === 'left' ? this.leftGrab : this.rightGrab) !== null) {
      this.releaseGrab(side, true);
    }

    // Expressive non-grab arm animation states (exponentially smoothed for clean Pixar-style arcs!)
    const isThisPunch =
      (side === 'left' && this.attackType === 'punchLeft') ||
      (side === 'right' && this.attackType === 'punchRight');
    const isOtherPunch =
      (side === 'left' && this.attackType === 'punchRight') ||
      (side === 'right' && this.attackType === 'punchLeft');

    let tgtUpper = 0.2;
    let tgtFore = 0.62;
    let tgtYawOff = 0;
    let tgtRoll = sign * 0.22;
    let kpU = 12;
    let kdU = 2.1;
    let maxU = 28;
    let kpF = 9;
    let kdF = 1.6;
    let maxF = 22;
    let smoothRate = 16;

    if (this.throwAnimTimer > 0) {
      // Big two-hand overhead/forward heave follow-through!
      tgtUpper = 2.08;
      tgtFore = 1.98;
      tgtYawOff = -sign * 0.14;
      tgtRoll = sign * 0.12;
      kpU = 30; kdU = 3.2; maxU = 68;
      kpF = 24; kdF = 2.6; maxF = 54;
      smoothRate = 32;
    } else if (this.dodgeTimer > 0) {
      // Sleek swept-back aerodynamic evade arms
      tgtUpper = -0.72;
      tgtFore = -0.18;
      tgtRoll = sign * 0.28;
      kpU = 22; kdU = 2.8; maxU = 46;
      kpF = 16; kdF = 2.2; maxF = 34;
      smoothRate = 28;
    } else if (this.specialPower === 'arrowShot' && this.specialAnimTimer > 0) {
      const phase = 1 - this.specialAnimTimer / 0.62;
      if (phase < 0.24) {
        tgtUpper = side === 'left' ? 0.72 : 1.24;
        tgtFore = side === 'left' ? 1.74 : 2.12;
        tgtYawOff = side === 'left' ? -0.48 : 0.52;
        tgtRoll = sign * 0.12;
      } else if (phase < 0.49) {
        tgtUpper = side === 'left' ? 2.2 : 1.72;
        tgtFore = side === 'left' ? 2.16 : 1.34;
        tgtYawOff = side === 'left' ? -0.08 : 0.18;
        tgtRoll = sign * 0.04;
      } else {
        tgtUpper = side === 'left' ? 1.62 : 1.38;
        tgtFore = side === 'left' ? 1.82 : 1.24;
        tgtYawOff = side === 'left' ? -0.12 : 0.1;
        tgtRoll = sign * 0.08;
      }
      kpU = 28; kdU = 3.1; maxU = 64;
      kpF = 23; kdF = 2.7; maxF = 52;
      smoothRate = 32;
    } else if (this.attackType === 'headbutt') {
      tgtUpper = -0.78;
      tgtFore = -0.22;
      tgtRoll = sign * 0.24;
      kpU = 20; kdU = 2.8; maxU = 42;
      kpF = 13; kdF = 2.0; maxF = 28;
      smoothRate = 24;
    } else if (isThisPunch) {
      tgtUpper = 1.58;
      tgtFore = 1.6;
      tgtRoll = 0;
      kpU = 30; kdU = 3.2; maxU = 68;
      kpF = 24; kdF = 2.6; maxF = 54;
      smoothRate = 30;
    } else if (isOtherPunch) {
      tgtYawOff = -sign * 0.45;
      tgtUpper = 0.72;
      tgtFore = 1.85;
      tgtRoll = sign * 0.14;
      kpU = 17; kdU = 2.4; maxU = 36;
      kpF = 15; kdF = 2.0; maxF = 30;
      smoothRate = 24;
    } else if (airFalling) {
      const windmill = Math.sin(this.animTime * 13 + (side === 'left' ? 0 : Math.PI));
      tgtUpper = 1.85 + windmill * 0.68;
      tgtFore = 2.2 + windmill * 0.48;
      tgtRoll = sign * (0.42 + windmill * 0.18);
      kpU = 12; kdU = 1.9; maxU = 28;
      kpF = 8; kdF = 1.5; maxF = 20;
      smoothRate = 14;
    } else if (airRising) {
      tgtUpper = 1.25;
      tgtFore = 1.75;
      tgtRoll = sign * 0.34;
      kpU = 13; kdU = 2.0; maxU = 30;
      kpF = 9; kdF = 1.6; maxF = 22;
      smoothRate = 18;
    } else {
      // Smoothly cross-fade idle breathing stance <-> wide sinusoidal running arm pump!
      const mb = this.moveBlend;
      const rf = this.runBlend;
      const breathArm = Math.sin(this.idlePhase + sign * 0.4) * 0.075;
      const idleU = 0.2 + breathArm;
      const idleF = 0.62 + breathArm * 1.3;
      const runU = -swing * (0.82 + 0.58 * rf) + 0.08 + 0.05 * rf;
      const runF = runU + 0.76 + 0.6 * rf;
      // Smooth sine inward swing across chest (zero sign-flip elbow jerk!)
      const runYaw = swing * sign * 0.18 * rf;
      tgtUpper = idleU + (runU - idleU) * mb;
      tgtFore = idleF + (runF - idleF) * mb;
      tgtYawOff = runYaw * mb;
      tgtRoll = sign * (0.22 + 0.05 * rf * mb);
      kpU = 10.5 + (2.5 + 8.5 * rf) * mb;
      kdU = 2.0 + (0.2 + 0.6 * rf) * mb;
      maxU = 24 + (6 + 18 * rf) * mb;
      kpF = 7.5 + (2.0 + 7.0 * rf) * mb;
      kdF = 1.4 + (0.3 + 0.5 * rf) * mb;
      maxF = 18 + (6 + 14 * rf) * mb;
      smoothRate = isMoving ? 20 : 14;
    }

    const alpha = 1 - Math.exp(-smoothRate * dt);
    if (side === 'left') {
      this.lUpperPitch += (tgtUpper - this.lUpperPitch) * alpha;
      this.lForePitch += (tgtFore - this.lForePitch) * alpha;
      this.lArmYawOff += (tgtYawOff - this.lArmYawOff) * alpha;
      this.lArmRoll += (tgtRoll - this.lArmRoll) * alpha;
      this.composeYawPitchRoll(this.facingYaw + this.lArmYawOff, this.lUpperPitch, this.lArmRoll, this.qTarget);
      this.applyOrientationPD(upper, this.qTarget, kpU, kdU, maxU, dt);
      this.composeYawPitchRoll(this.facingYaw + this.lArmYawOff * 1.25, this.lForePitch, this.lArmRoll * 0.45, this.qTarget);
      this.applyOrientationPD(fore, this.qTarget, kpF, kdF, maxF, dt);
    } else {
      this.rUpperPitch += (tgtUpper - this.rUpperPitch) * alpha;
      this.rForePitch += (tgtFore - this.rForePitch) * alpha;
      this.rArmYawOff += (tgtYawOff - this.rArmYawOff) * alpha;
      this.rArmRoll += (tgtRoll - this.rArmRoll) * alpha;
      this.composeYawPitchRoll(this.facingYaw + this.rArmYawOff, this.rUpperPitch, this.rArmRoll, this.qTarget);
      this.applyOrientationPD(upper, this.qTarget, kpU, kdU, maxU, dt);
      this.composeYawPitchRoll(this.facingYaw + this.rArmYawOff * 1.25, this.rForePitch, this.rArmRoll * 0.45, this.qTarget);
      this.applyOrientationPD(fore, this.qTarget, kpF, kdF, maxF, dt);
    }
  }

  private activateSpecial(moveMag: number, moveX: number, moveZ: number): void {
    this.specialCooldown = this.specialCooldownDuration;
    this.squashVel += this.specialPower === 'arrowShot' ? 4.4 : 3.6;

    if (this.specialPower === 'flashDash') {
      this.specialAnimTimer = 0;
      const dx = moveMag > 0.12 ? moveX : this.vFwd.x;
      const dz = moveMag > 0.12 ? moveZ : this.vFwd.z;
      const len = Math.max(0.01, Math.hypot(dx, dz));
      this.dodgeDirX = dx / len;
      this.dodgeDirZ = dz / len;
      this.dodgeLocalFwd = clamp(this.dodgeDirX * this.vFwd.x + this.dodgeDirZ * this.vFwd.z, -1, 1);
      this.dodgeLocalSide = clamp(this.dodgeDirX * this.vRight.x + this.dodgeDirZ * this.vRight.z, -1, 1);
      this.releaseAllGrabs(false);
      this.dodgeTimer = 0.28;
      this.specialDashTimer = 0.28;
      this.dodgeCooldown = Math.max(this.dodgeCooldown, 0.72);
      this.knockbackGrace = 0.35;
      for (const entry of this.parts.values()) {
        const velocity = entry.body.linvel();
        entry.body.setLinvel(
          {
            x: this.dodgeDirX * 13.2,
            y: Math.max(velocity.y * 0.35, 2.8),
            z: this.dodgeDirZ * 13.2,
          },
          true,
        );
      }
      this.grounded = false;
      this.callbacks.onDodge?.(this, new THREE.Vector3(this.dodgeDirX, 0, this.dodgeDirZ));
      this.callbacks.onDodgeTrail?.(this);
      this.callbacks.onSpecial?.(this, this.specialPower);
    } else if (this.specialPower === 'arrowShot') {
      this.specialAnimTimer = 0.62;
      this.pendingSpecial = this.specialPower;
      this.pendingSpecialDelay = 0.14;
      this.callbacks.onSpecialWindup?.(this, this.specialPower);
    }
  }

  private firePunch(side: HandSide): void {
    const upper = side === 'left' ? this.leftUpperArm : this.rightUpperArm;
    const fore = side === 'left' ? this.leftForearm : this.rightForearm;
    const twistSign = side === 'left' ? -1 : 1;

    fore.applyImpulse({ x: this.vFwd.x * 28, y: 4.5, z: this.vFwd.z * 28 }, true);
    upper.applyImpulse({ x: this.vFwd.x * 16, y: 2.5, z: this.vFwd.z * 16 }, true);
    this.torso.applyTorqueImpulse({ x: 0, y: twistSign * 11, z: 0 }, true);
    this.squashVel += 1.6;

    if (side === 'left') this.punchLeftCooldown = 0.34;
    else this.punchRightCooldown = 0.34;
    this.attackActiveTimer = 0.26;
    this.attackType = side === 'left' ? 'punchLeft' : 'punchRight';
    this.attackHitIds.clear();
    this.callbacks.onHeadbutt?.(this.getHandWorldAnchor(side));
  }

  private fireHeadbutt(): void {
    this.head.applyImpulse({ x: this.vFwd.x * 42, y: 10, z: this.vFwd.z * 42 }, true);
    this.torso.applyImpulse({ x: this.vFwd.x * 92, y: 20, z: this.vFwd.z * 92 }, true);
    this.pelvis.applyImpulse({ x: this.vFwd.x * 40, y: 10, z: this.vFwd.z * 40 }, true);
    // Forward snap torque around character's right axis (-vRight pitches +Y forward toward -Z!)
    this.torso.applyTorqueImpulse({ x: -this.vRight.x * 15, y: 0, z: -this.vRight.z * 15 }, true);
    this.squashVel += 2.6;

    this.headbuttCooldown = 0.58;
    this.attackActiveTimer = 0.32;
    this.attackType = 'headbutt';
    this.attackHitIds.clear();
    const hp = this.head.translation();
    this.callbacks.onHeadbutt?.(new THREE.Vector3(hp.x, hp.y, hp.z));
  }

  /**
   * Hard post-step safety clamp called right after `physics.step()` to neutralize any
   * Rapier solver/depenetration impulse spikes before they can launch a fighter skyward.
   */
  public clampPostStepVelocities(): void {
    if (this.isOut) return;
    for (const entry of this.parts.values()) {
      const v = entry.body.linvel();
      let vx = v.x;
      let vy = v.y;
      let vz = v.z;
      let changed = false;
      if (vy > 10.2) {
        vy = 10.2;
        changed = true;
      }
      const speed = Math.hypot(vx, vy, vz);
      if (speed > 18.0) {
        const s = 18.0 / speed;
        vx *= s;
        vy *= s;
        vz *= s;
        changed = true;
      }
      if (changed) {
        entry.body.setLinvel({ x: vx, y: vy, z: vz }, true);
      }
    }
  }

  /**
   * Checks contact-force events involving this character's head or active attacks.
   */
  public processImpactEvents(
    allCharacters: Map<string, RagdollCharacter>,
    onCrateHit: (colliderHandle: number, damage: number) => void,
    dt = FIXED_DT,
  ): void {
    if (this.isOut || this.spawnGraceTimer > 0) return;
    this.clampPostStepVelocities();

    const headMass = 4.5;
    for (const ev of this.physics.contactForces) {
      const c1 = ev.collider1;
      const c2 = ev.collider2;
      const m1 = this.physics.getColliderMeta(c1);
      const m2 = this.physics.getColliderMeta(c2);

      const isMyHead1 = c1 === this.headCollider.handle;
      const isMyHead2 = c2 === this.headCollider.handle;

      if (isMyHead1 || isMyHead2) {
        const otherCol = isMyHead1 ? c2 : c1;
        const otherMeta = isMyHead1 ? m2 : m1;
        if (!otherMeta || otherMeta.ownerId === this.id) continue;

        const isHeadbuttingRival =
          this.attackType === 'headbutt' &&
          this.attackActiveTimer > 0 &&
          otherMeta.kind === 'ragdoll' &&
          otherMeta.ownerId !== undefined;
        const dv = (ev.maxForceMagnitude * dt) / headMass;
        const attacker = otherMeta.ownerId ? allCharacters.get(otherMeta.ownerId) : undefined;
        const isDodgingAttacker = Boolean(
          attacker && attacker.dodgeTimer > 0 && attacker.specialDashTimer <= 0,
        );
        const attackerBoost =
          attacker && attacker.attackActiveTimer > 0 ? 2.4 : 0;

        if (attacker && !isHeadbuttingRival && !isDodgingAttacker) {
          this.markAttacker(attacker.id);
        }

        const effectiveDv = dv + attackerBoost;
        // Static arena floor needs a much harder slam to self-KO so routine falls don't stun-lock!
        const koThreshold = otherMeta.kind === 'arena' ? 8.8 : 5.4;
        if (
          !isHeadbuttingRival &&
          !isDodgingAttacker &&
          effectiveDv > koThreshold &&
          this.impactCooldown <= 0
        ) {
          if (this.dodgeTimer > 0) {
            this.triggerPerfectDodge();
            continue;
          }
          this.impactCooldown = 0.55;
          const hp = this.head.translation();
          const knockDir = attacker
            ? new THREE.Vector3(
                hp.x - attacker.head.translation().x,
                0,
                hp.z - attacker.head.translation().z,
              )
            : undefined;
          this.callbacks.onHit?.(new THREE.Vector3(hp.x, hp.y, hp.z), clamp(effectiveDv / 10, 0.4, 1.0));
          this.triggerKO(3.0, attacker?.id, knockDir);
        }

        // Headbutting a crate deals heavy damage!
        if (this.attackType === 'headbutt' && otherMeta.kind === 'crate') {
          onCrateHit(otherCol, 110);
        }
      }
    }

    // Active attack melee hit check (reliable punches/headbutts even against slightly lower-force contacts!)
    if (this.attackActiveTimer > 0 && this.attackType !== 'none') {
      const attackCol =
        this.attackType === 'headbutt'
          ? this.headCollider
          : this.attackType === 'punchLeft'
            ? this.leftForearmCollider
            : this.rightForearmCollider;
      const attackPos = attackCol.translation();

      this.physics.world.contactPairsWith(attackCol, (otherCol) => {
        if (!otherCol.isValid() || otherCol.isSensor()) return;
        const om = this.physics.getColliderMeta(otherCol.handle);
        if (!om || om.ownerId === this.id) return;

        if (om.kind === 'crate') {
          const hitKey = `crate:${om.crateId}`;
          if (!this.attackHitIds.has(hitKey)) {
            this.attackHitIds.add(hitKey);
            const otherBody = otherCol.parent();
            if (otherBody) {
              otherBody.applyImpulse(
                { x: this.vFwd.x * 48, y: 14, z: this.vFwd.z * 48 },
                true,
              );
            }
            onCrateHit(otherCol.handle, this.attackType === 'headbutt' ? 110 : 65);
          }
          return;
        }

        if (om.kind === 'ragdoll' && om.ownerId && !this.attackHitIds.has(om.ownerId)) {
          const victim = allCharacters.get(om.ownerId);
          if (!victim || victim.isOut) return;
          this.attackHitIds.add(om.ownerId);
          if (victim.dodgeTimer > 0) {
            victim.triggerPerfectDodge();
            return;
          }
          victim.markAttacker(this.id);

          const isHeadHit = om.part === 'head' || this.attackType === 'headbutt';
          const knockForce = this.attackType === 'headbutt' ? 92 : 52;
          victim.knockbackGrace = 0.35;
          victim.torso.applyImpulse(
            { x: this.vFwd.x * knockForce, y: isHeadHit ? 24 : 11, z: this.vFwd.z * knockForce },
            true,
          );
          if (isHeadHit) {
            victim.head.applyImpulse(
              { x: this.vFwd.x * knockForce * 0.55, y: 18, z: this.vFwd.z * knockForce * 0.55 },
              true,
            );
            this.callbacks.onHit?.(new THREE.Vector3(attackPos.x, attackPos.y, attackPos.z), 0.95);
            if (this.attackType === 'headbutt' || om.part === 'head') {
              victim.triggerKO(3.0, this.id, this.vFwd.clone());
            }
          }
        }
      });
    }
  }

  public syncVisuals(dt: number, inputState?: { grabLeft: boolean; grabRight: boolean }): void {
    if (this.isOut) return;

    for (const entry of this.parts.values()) {
      const t = entry.body.translation();
      const r = entry.body.rotation();
      entry.mesh.position.set(t.x, t.y, t.z);
      entry.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
    if (this.archerBow) {
      const t = this.torso.translation();
      const r = this.torso.rotation();
      this.qAux.set(r.x, r.y, r.z, r.w);
      this.vTmp.set(0, 0, 0.26).applyQuaternion(this.qAux);
      this.archerBow.position.set(t.x + this.vTmp.x, t.y + this.vTmp.y, t.z + this.vTmp.z);
      this.archerBow.quaternion.copy(this.qAux);
    }

    // Glove feedback color (yellow when reaching, green when locked onto target)
    if (this.leftGrab) {
      this.leftGloveMat.color.setHex(0x34d399);
    } else if (inputState?.grabLeft) {
      this.leftGloveMat.color.setHex(0xfde047);
    } else {
      this.leftGloveMat.color.setHex(this.config.gloveColor);
    }

    if (this.rightGrab) {
      this.rightGloveMat.color.setHex(0x34d399);
    } else if (inputState?.grabRight) {
      this.rightGloveMat.color.setHex(0xfde047);
    } else {
      this.rightGloveMat.color.setHex(this.config.gloveColor);
    }

    // KO flash, dodge cyan sheen, & spinning golden stars above Head
    if (this.koFlashTimer > 0) {
      const flash = clamp(this.koFlashTimer / KO_FLASH_DURATION, 0, 1);
      this.headMat.color.copy(this.basePrimaryColor).lerp(this.koFlashColor, flash);
      this.bodyMat.color.copy(this.basePrimaryColor).lerp(this.koFlashColor, flash);
      this.headMat.emissive.setHex(0xfbbf24);
      this.headMat.emissiveIntensity = flash * 0.65;
      this.bodyMat.emissive.setHex(0x000000);
      this.bodyMat.emissiveIntensity = 0;
    } else if (this.dodgeTimer > 0) {
      const glow = 0.25 + 0.55 * Math.sin((this.dodgeTimer / 0.28) * Math.PI);
      this.headMat.color.copy(this.basePrimaryColor).lerp(this.koFlashColor, 0.25);
      this.bodyMat.color.copy(this.basePrimaryColor).lerp(this.koFlashColor, 0.25);
      this.headMat.emissive.setHex(0x38bdf8);
      this.headMat.emissiveIntensity = glow;
      this.bodyMat.emissive.setHex(0x38bdf8);
      this.bodyMat.emissiveIntensity = glow * 0.85;
    } else if (this.koTimer > 0) {
      this.headMat.color.copy(this.basePrimaryColor).multiplyScalar(0.8);
      this.bodyMat.color.copy(this.basePrimaryColor).multiplyScalar(0.8);
      this.headMat.emissive.setHex(0x450a0a);
      this.headMat.emissiveIntensity = 0.25;
      this.bodyMat.emissive.setHex(0x000000);
      this.bodyMat.emissiveIntensity = 0;
    } else {
      this.headMat.color.copy(this.basePrimaryColor);
      this.bodyMat.color.copy(this.basePrimaryColor);
      this.headMat.emissive.setHex(0x000000);
      this.headMat.emissiveIntensity = 0;
      this.bodyMat.emissive.setHex(0x000000);
      this.bodyMat.emissiveIntensity = 0;
    }

    if (this.koTimer > 0) {
      const hp = this.head.translation();
      this.koStarsGroup.visible = true;
      this.koStarsGroup.position.set(hp.x, hp.y + 0.45, hp.z);
      this.koStarSpin += dt * 5.2;
      this.koStarsGroup.rotation.y = this.koStarSpin;
      this.koStarsGroup.children.forEach((child, idx) => {
        child.rotation.y = -this.koStarSpin * 2 + idx;
        child.position.y = Math.sin(this.koStarSpin * 1.6 + idx * 1.5) * 0.06;
      });
    } else {
      this.koStarsGroup.visible = false;
    }

    // ─── Visual squash-and-stretch spring (purely cosmetic, colliders stay 1:1!) ───
    const springF = -this.squashAmt * 180 - this.squashVel * 14;
    this.squashVel += springF * dt;
    this.squashAmt = clamp(this.squashAmt + this.squashVel * dt, -0.22, 0.22);
    const breathScale = this.koTimer <= 0 ? Math.sin(this.idlePhase) * 0.022 : 0;
    const sy = 1 + this.squashAmt + breathScale;
    const sxz = 1 / Math.sqrt(Math.max(0.65, sy));
    this.torsoVisualPivot.scale.set(sxz, sy, sxz);
    this.headVisualPivot.scale.set(1 + (sxz - 1) * 0.45, 1 + (sy - 1) * 0.45, 1 + (sxz - 1) * 0.45);

    // ─── Expressive eyes (periodic blink + KO squint) ───
    if (this.koTimer > 0) {
      this.leftEyeMesh.scale.set(1.1, 0.24, 1);
      this.rightEyeMesh.scale.set(1.1, 0.24, 1);
    } else {
      const startled = !this.grounded && this.pelvis.linvel().y < -1.2;
      this.blinkCooldown -= dt;
      if (this.blinkCooldown <= 0) {
        this.blinkTimer = 0.12;
        this.blinkCooldown = 2.6 + Math.random() * 2.8;
      }
      if (this.blinkTimer > 0) {
        this.blinkTimer -= dt;
        this.leftEyeMesh.scale.y = 0.14;
        this.rightEyeMesh.scale.y = 0.14;
      } else {
        const eyeY = startled ? 1.24 : 1.0;
        this.leftEyeMesh.scale.set(1, eyeY, 1);
        this.rightEyeMesh.scale.set(1, eyeY, 1);
      }
    }

    // ─── Secondary motion: trailing headband knot tails whip with movement! ───
    if (this.headbandTail1 && this.headbandTail2) {
      const pVel = this.pelvis.linvel();
      const wave = Math.sin(this.animTime * (6 + this.lastSpeed * 2.2));
      const lift = clamp(this.lastSpeed * 0.14 - pVel.y * 0.06, -0.35, 0.72);
      this.headbandTail1.rotation.x = 0.22 + lift + wave * (0.08 + this.lastSpeed * 0.03);
      this.headbandTail1.rotation.y = -0.22 + wave * 0.18;
      this.headbandTail2.rotation.x = 0.14 + lift * 0.85 - wave * (0.08 + this.lastSpeed * 0.025);
      this.headbandTail2.rotation.y = 0.22 - wave * 0.16;
    }

    const p = this.pelvis.translation();
    const hasGround = this.groundDist < 12;
    const heightAbove = Math.max(0, this.groundDist - 0.52);
    const groundY = p.y - this.groundDist;
    this.contactShadow.visible = hasGround;
    if (hasGround) {
      this.contactShadow.position.set(p.x, groundY + 0.018, p.z);
      this.contactShadow.scale.set(1.6 + heightAbove * 0.08, 1.2 + heightAbove * 0.06, 1);
      setContactShadowOpacity(this.contactShadow, clamp(0.34 - heightAbove * 0.025, 0.1, 0.34));
    }

    if (this.groundRing) {
      this.groundRing.visible = hasGround;
      if (hasGround) {
        this.groundRing.position.set(p.x, groundY + 0.035, p.z);
        this.groundRing.scale.setScalar(1 + Math.min(heightAbove * 0.08, 0.24));
        (this.groundRing.material as THREE.MeshPhysicalMaterial).opacity = clamp(
          0.72 - heightAbove * 0.035,
          0.36,
          0.72,
        );
      }
    }
  }

  public dispose(scene: THREE.Scene): void {
    this.releaseAllGrabs(false);
    this.setArcherBow(false);
    for (const j of this.joints) {
      this.physics.safeRemoveJoint(j, false);
    }
    this.joints.length = 0;
    for (const p of this.parts.values()) {
      this.physics.safeRemoveBody(p.body);
    }
    this.parts.clear();
    scene.remove(this.rootGroup);
    this.contactShadow.geometry.dispose();
    this.contactShadow.material.dispose();
    this.groundRing?.geometry.dispose();
    (this.groundRing?.material as THREE.Material | undefined)?.dispose();
    this.bodyMat.dispose();
    this.headMat.dispose();
    this.pantsMat.dispose();
    this.leftGloveMat.dispose();
    this.rightGloveMat.dispose();
  }
}
