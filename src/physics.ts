import RAPIER from '@dimforge/rapier3d';
import '@dimforge/rapier3d/rapier_wasm3d.js';

export { RAPIER };

export const FIXED_DT = 1 / 60;
export const GRAVITY = { x: 0, y: -12.5, z: 0 };

/** 16-bit collision group bits */
export const GROUP_ARENA = 1 << 0;
export const GROUP_PROP = 1 << 1;
export const characterGroupBit = (slot: number): number => 1 << (2 + slot);

/**
 * Packs Rapier's InteractionGroups (high 16 bits = membership, low 16 bits = filter).
 */
export function makeInteractionGroups(membership: number, filter: number): number {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

export const GROUPS_ARENA = makeInteractionGroups(GROUP_ARENA, 0xffff);
export const GROUPS_PROP = makeInteractionGroups(GROUP_PROP, 0xffff);

export function makeCharacterGroups(slot: number): number {
  const selfBit = characterGroupBit(slot);
  return makeInteractionGroups(selfBit, 0xffff & ~selfBit);
}

export type BodyKind = 'arena' | 'crate' | 'plank' | 'ragdoll';

export interface BodyMeta {
  kind: BodyKind;
  ownerId?: string;
  part?: string;
  crateId?: number;
  grabbable: boolean;
}

export interface ColliderMeta {
  kind: BodyKind;
  ownerId?: string;
  part?: string;
  isHandSensor?: boolean;
  handSide?: 'left' | 'right';
  crateId?: number;
  noGroundSupport?: boolean;
}

export interface ContactForceRecord {
  collider1: number;
  collider2: number;
  maxForceMagnitude: number;
  totalForceMagnitude: number;
  dirX: number;
  dirY: number;
  dirZ: number;
}

export class PhysicsContext {
  public readonly world: RAPIER.World;
  public readonly eventQueue: RAPIER.EventQueue;
  public readonly bodyMeta = new Map<number, BodyMeta>();
  public readonly colliderMeta = new Map<number, ColliderMeta>();
  public readonly contactForces: ContactForceRecord[] = [];

  constructor() {
    this.world = new RAPIER.World(GRAVITY);
    this.world.timestep = FIXED_DT;
    this.world.numSolverIterations = 8;
    this.world.numAdditionalFrictionIterations = 4;
    this.world.numInternalPgsIterations = 2;
    this.world.integrationParameters.maxCcdSubsteps = 8;
    this.eventQueue = new RAPIER.EventQueue(true);
  }

  public registerBody(body: RAPIER.RigidBody, meta: BodyMeta): void {
    this.bodyMeta.set(body.handle, meta);
  }

  public registerCollider(collider: RAPIER.Collider, meta: ColliderMeta): void {
    this.colliderMeta.set(collider.handle, meta);
  }

  public getBodyMeta(handle: number): BodyMeta | undefined {
    return this.bodyMeta.get(handle);
  }

  public getColliderMeta(handle: number): ColliderMeta | undefined {
    return this.colliderMeta.get(handle);
  }

  public step(): void {
    this.contactForces.length = 0;
    this.world.step(this.eventQueue);
    this.eventQueue.drainContactForceEvents((ev) => {
      const dir = ev.maxForceDirection();
      this.contactForces.push({
        collider1: ev.collider1(),
        collider2: ev.collider2(),
        maxForceMagnitude: ev.maxForceMagnitude(),
        totalForceMagnitude: ev.totalForceMagnitude(),
        dirX: dir.x,
        dirY: dir.y,
        dirZ: dir.z,
      });
    });
    // Clear collision events queue so memory stays bounded.
    this.eventQueue.drainCollisionEvents(() => {});
  }

  public safeRemoveJoint(joint: RAPIER.ImpulseJoint | null | undefined, wakeUp = true): void {
    if (!joint) return;
    try {
      if (joint.isValid()) {
        this.world.removeImpulseJoint(joint, wakeUp);
      }
    } catch {
      // Handle may already have been invalidated when an attached body was removed.
    }
  }

  public safeRemoveBody(body: RAPIER.RigidBody | null | undefined): void {
    if (!body) return;
    try {
      if (!body.isValid()) return;
      const numCol = body.numColliders();
      for (let i = 0; i < numCol; i++) {
        this.colliderMeta.delete(body.collider(i).handle);
      }
      this.bodyMeta.delete(body.handle);
      this.world.removeRigidBody(body);
    } catch {
      // Ignore already-freed bodies.
    }
  }

  public dispose(): void {
    this.bodyMeta.clear();
    this.colliderMeta.clear();
    this.eventQueue.free();
    this.world.free();
  }
}

