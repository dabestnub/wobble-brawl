import { ARENA_HALF_SIZE } from './arena';
import type { ParkourCourse } from './parkour';
import type { RagdollCharacter, RagdollInput } from './ragdoll';

/**
 * Clumsy, lively party-brawler AI controller.
 * - Wanders toward nearest rival (slight preference for the player)
 * - Steers back inward if close to a ledge without a KO'd captive
 * - Raises hands to grab when close, hoists KO'd victims toward the nearest edge to throw off
 * - Periodically swings headbutts, jumps, and wiggles free when grabbed
 */
export class BotAI {
  private decisionTimer = 0;
  private wanderAngle = Math.random() * Math.PI * 2;
  private grabHoldTimer = 0;
  private wantGrabLeft = false;
  private wantGrabRight = false;
  private actionCooldown = 0.8 + Math.random() * 1.2;
  private throwTimer = 0;
  private parkourLaneSign: number | null = null;
  private stuckTimer = 0;
  private lastProgressZ = 0;
  private parkourJumpCooldown = 0;

  public computeInput(
    bot: RagdollCharacter,
    allCharacters: RagdollCharacter[],
    dt: number,
  ): RagdollInput {
    const empty: RagdollInput = {
      moveX: 0,
      moveZ: 0,
      jump: false,
      grabLeft: false,
      grabRight: false,
      punchLeft: false,
      punchRight: false,
      lift: false,
      headbutt: false,
    };

    if (bot.isOut || bot.koTimer > 0) {
      this.wantGrabLeft = false;
      this.wantGrabRight = false;
      this.grabHoldTimer = 0;
      return empty;
    }

    this.decisionTimer -= dt;
    this.actionCooldown -= dt;

    if (this.decisionTimer <= 0) {
      this.decisionTimer = 0.35 + Math.random() * 0.4;
      this.wanderAngle += (Math.random() - 0.5) * 1.4;
    }

    const pos = bot.getPosition();

    // Pick closest active target (favoring player slightly so fights stay exciting)
    let target: RagdollCharacter | null = null;
    let bestScore = Infinity;
    for (const other of allCharacters) {
      if (other.id === bot.id || other.isOut) continue;
      const op = other.getPosition();
      const d = Math.hypot(op.x - pos.x, op.z - pos.z);
      const bias = other.isPlayer ? -1.4 : 0;
      if (d + bias < bestScore) {
        bestScore = d + bias;
        target = other;
      }
    }

    // Check if bot is actively holding a rival
    let heldVictim: RagdollCharacter | null = null;
    for (const other of allCharacters) {
      if (other.id !== bot.id && bot.isGrabbingOwner(other.id)) {
        heldVictim = other;
        break;
      }
    }

    let moveX = 0;
    let moveZ = 0;
    let lift = false;
    let headbutt = false;
    let jump = false;
    let dodge = false;
    let punchLeft = false;
    let punchRight = false;
    let aimYaw: number | null = null;

    if (heldVictim) {
      this.grabHoldTimer += dt;
      if (heldVictim.koTimer > 0) {
        // Carry KO'd opponent toward nearest arena edge and lift to throw them off!
        lift = true;
        const dxPos = ARENA_HALF_SIZE - pos.x;
        const dxNeg = pos.x + ARENA_HALF_SIZE;
        const dzPos = ARENA_HALF_SIZE - pos.z;
        const dzNeg = pos.z + ARENA_HALF_SIZE;
        const minEdge = Math.min(dxPos, dxNeg, dzPos, dzNeg);

        if (minEdge === dxPos) moveX = 1;
        else if (minEdge === dxNeg) moveX = -1;
        else if (minEdge === dzPos) moveZ = 1;
        else moveZ = -1;

        this.throwTimer += dt;
        if (minEdge < 1.35 || this.throwTimer > 2.2) {
          this.wantGrabLeft = false;
          this.wantGrabRight = false;
          this.throwTimer = 0;
        }
      } else {
        // Grappling awake rival: occasionally headbutt or hoist-and-toss
        const op = heldVictim.getPosition();
        moveX = (op.x - pos.x) * 0.6 + Math.cos(this.wanderAngle) * 0.5;
        moveZ = (op.z - pos.z) * 0.6 + Math.sin(this.wanderAngle) * 0.5;
        if (this.grabHoldTimer > 1.0 && Math.random() < dt * 1.4) {
          lift = true;
        }
        if (this.actionCooldown <= 0) {
          headbutt = true;
          this.actionCooldown = 1.2 + Math.random() * 1.1;
        }
        if (this.grabHoldTimer > 2.6) {
          this.wantGrabLeft = false;
          this.wantGrabRight = false;
          this.grabHoldTimer = 0;
        }
      }
    } else if (target) {
      this.grabHoldTimer = 0;
      this.throwTimer = 0;
      const tp = target.getPosition();
      const dx = tp.x - pos.x;
      const dz = tp.z - pos.z;
      const dist = Math.hypot(dx, dz);

      if (dist > 0.01) {
        const dirX = dx / dist;
        const dirZ = dz / dist;
        // Add goofy clumsy weave when approaching
        const weave = Math.sin(this.wanderAngle * 2.1) * 0.25;
        moveX = dirX - dirZ * weave;
        moveZ = dirZ + dirX * weave;
        aimYaw = Math.atan2(-dirX, -dirZ);
      }

      if (dist < 2.25) {
        if (!this.wantGrabLeft && !this.wantGrabRight && Math.random() < dt * 3.2) {
          this.wantGrabLeft = Math.random() < 0.78;
          this.wantGrabRight = Math.random() < 0.78;
        }
        if (this.actionCooldown <= 0) {
          const roll = Math.random();
          if (roll < 0.55) {
            headbutt = true;
          } else if (roll < 0.8) {
            punchLeft = true;
          } else {
            punchRight = true;
          }
          this.actionCooldown = 1.1 + Math.random() * 1.5;
        }
      } else {
        if (Math.random() < dt * 2.0) {
          this.wantGrabLeft = false;
          this.wantGrabRight = false;
        }
        if (dist > 3.5 && dist < 7.0 && bot.grounded && Math.random() < dt * 0.35) {
          jump = true;
        }
      }
    } else {
      // No target: roam toward center
      moveX = -pos.x * 0.2 + Math.cos(this.wanderAngle) * 0.5;
      moveZ = -pos.z * 0.2 + Math.sin(this.wanderAngle) * 0.5;
      this.wantGrabLeft = false;
      this.wantGrabRight = false;
    }

    // Edge safety reflex: stay on the rooftop when not actively tossing a KO'd rival
    const safeLimit = ARENA_HALF_SIZE - 1.65;
    if (!heldVictim || heldVictim.koTimer <= 0) {
      if (pos.x > safeLimit) moveX -= (pos.x - safeLimit) * 1.6;
      if (pos.x < -safeLimit) moveX -= (pos.x + safeLimit) * 1.6;
      if (pos.z > safeLimit) moveZ -= (pos.z - safeLimit) * 1.6;
      if (pos.z < -safeLimit) moveZ -= (pos.z + safeLimit) * 1.6;
    }

    // If someone grabbed this bot while walking near edge, try to fight back!
    const grabbedByOther = allCharacters.some(
      (other) => other.id !== bot.id && other.isGrabbingOwner(bot.id),
    );
    if (grabbedByOther && this.actionCooldown <= 0) {
      headbutt = true;
      jump = Math.random() < 0.35;
      this.wantGrabLeft = true;
      this.wantGrabRight = true;
      this.actionCooldown = 0.9 + Math.random() * 0.9;
    }

    const mag = Math.hypot(moveX, moveZ);
    if (mag > 1) {
      moveX /= mag;
      moveZ /= mag;
    }

    // Occasional stylish evade roll when the player lunges with a headbutt!
    if (
      target &&
      target.isPlayer &&
      target.isAttacking() &&
      bot.dodgeCooldown <= 0 &&
      Math.random() < dt * 2.2
    ) {
      const tp = target.getPosition();
      const d = Math.hypot(tp.x - pos.x, tp.z - pos.z);
      if (d < 2.6) {
        dodge = true;
        // Strafe perpendicular to attacker lunge
        const dx = (pos.x - tp.x) / Math.max(0.1, d);
        const dz = (pos.z - tp.z) / Math.max(0.1, d);
        const side = Math.random() < 0.5 ? 1 : -1;
        moveX = -dz * side;
        moveZ = dx * side;
      }
    }

    return {
      moveX,
      moveZ,
      jump,
      grabLeft: this.wantGrabLeft,
      grabRight: this.wantGrabRight,
      punchLeft,
      punchRight,
      lift,
      headbutt,
      dodge,
      aimYaw,
    };
  }

  /**
   * Races along the ParkourCourse waypoints with lane variety, gap jumps,
   * stuck recovery, playful rival shoves, and finish-line celebration hops.
   */
  public computeParkourInput(
    bot: RagdollCharacter,
    allCharacters: RagdollCharacter[],
    course: ParkourCourse,
    dt: number,
  ): RagdollInput {
    const empty: RagdollInput = {
      moveX: 0,
      moveZ: 0,
      jump: false,
      grabLeft: false,
      grabRight: false,
      punchLeft: false,
      punchRight: false,
      lift: false,
      headbutt: false,
    };

    if (bot.isOut || bot.koTimer > 0) return empty;

    const rs = course.getRacerState(bot.id);
    if (!rs) return empty;

    if (this.parkourJumpCooldown > 0) this.parkourJumpCooldown -= dt;
    this.actionCooldown -= dt;

    // Celebrate on the Finish Plaza!
    if (rs.finished) {
      this.decisionTimer -= dt;
      if (this.decisionTimer <= 0) {
        this.decisionTimer = 0.9 + Math.random() * 0.8;
        this.wanderAngle = Math.random() * Math.PI * 2;
      }
      return {
        ...empty,
        moveX: Math.cos(this.wanderAngle) * 0.25,
        moveZ: Math.sin(this.wanderAngle) * 0.25,
        jump: bot.grounded && Math.random() < dt * 1.6,
      };
    }

    const pos = bot.getPosition();

    // Default each bot to its own branch off the starting grid so they split cleanly!
    if (this.parkourLaneSign === null) {
      this.parkourLaneSign = bot.slot === 1 ? -1 : 1;
    }

    // Stuck detection: if barely advancing in Z for > 1.8s, hop and pick a new lane side!
    if (Math.abs(pos.z - this.lastProgressZ) < 0.35) {
      this.stuckTimer += dt;
    } else {
      this.stuckTimer = 0;
      this.lastProgressZ = pos.z;
    }

    const wp = course.waypoints[Math.min(rs.waypointIdx, course.waypoints.length - 1)];
    const laneSign = this.parkourLaneSign;
    let tx = wp.x;
    if (wp.lanes && wp.lanes.length > 0) {
      const idx =
        wp.lanes.length === 2
          ? laneSign < 0
            ? 0
            : 1
          : bot.slot % wp.lanes.length;
      tx = wp.lanes[idx];
    } else {
      const spread = wp.spreadX ?? 0;
      tx = wp.x + laneSign * spread * (bot.slot === 1 ? 0.85 : 0.65);
    }
    const tz = wp.z;

    const dx = tx - pos.x;
    const dz = tz - pos.z;
    const dist = Math.max(0.01, Math.hypot(dx, dz));

    let moveX = dx / dist;
    let moveZ = dz / dist;
    let jump = false;
    let headbutt = false;
    let grabLeft = false;
    let grabRight = false;

    // Smart timing for moving platforms: track their live X so bots jump ONTO shuttles instead of thin air!
    const shuttleX = course.getMovingPlatformXAt(tz);
    if (shuttleX !== null) {
      const sdx = shuttleX - pos.x;
      const sd = Math.max(0.01, Math.hypot(sdx, dz));
      moveX = sdx / sd;
      moveZ = dz / sd;
      // Pause right at the edge if the shuttle is currently swung far sideways
      const zGapShuttle = pos.z - tz;
      if (zGapShuttle > 1.9 && zGapShuttle < 3.6 && Math.abs(shuttleX - pos.x) > 2.2) {
        moveX = sdx * 0.25;
        moveZ = 0;
      }
    }

    // Jump crisply off the front edge of slabs right before stepping-stone / shuttle gaps
    const zGap = pos.z - tz; // positive when behind waypoint
    const nearJumpWP =
      wp.jumpNear &&
      zGap > 1.7 &&
      zGap < 3.05 &&
      (shuttleX === null || Math.abs(shuttleX - pos.x) <= 2.35);
    const onSweeperZone =
      (pos.z < -87.5 && pos.z > -104.5) || (pos.z < -138.0 && pos.z > -144.2);

    if (bot.grounded && this.parkourJumpCooldown <= 0) {
      if (nearJumpWP) {
        jump = true;
        this.parkourJumpCooldown = 0.72;
      } else if (onSweeperZone && Math.random() < dt * 1.8) {
        jump = true;
        this.parkourJumpCooldown = 0.78;
      } else if (this.stuckTimer > 1.55) {
        jump = true;
        this.parkourLaneSign = laneSign * -1;
        this.stuckTimer = 0;
        this.parkourJumpCooldown = 0.65;
      }
    }

    // Playful Party-Racer chaos on wide decks (never stall on narrow stepping stones/beams!)
    if (!wp.lanes && shuttleX === null && this.actionCooldown <= 0) {
      for (const other of allCharacters) {
        if (other.id === bot.id || other.isOut) continue;
        const op = other.getPosition();
        const od = Math.hypot(op.x - pos.x, op.z - pos.z);
        if (od < 1.35 && Math.random() < 0.35) {
          if (Math.random() < 0.65) {
            headbutt = true;
          } else {
            grabLeft = true;
            grabRight = true;
          }
          this.actionCooldown = 2.6 + Math.random() * 1.8;
          break;
        }
      }
    }

    // Stay laser-accurate on narrow split lanes / bounce towers; subtle wobble only on wide decks
    const wobble = wp.lanes ? 0 : Math.sin(this.wanderAngle + pos.z * 0.45) * 0.08;
    moveX += wobble;

    const mag = Math.hypot(moveX, moveZ);
    if (mag > 1) {
      moveX /= mag;
      moveZ /= mag;
    }

    return {
      moveX,
      moveZ,
      jump,
      grabLeft,
      grabRight,
      punchLeft: false,
      punchRight: false,
      lift: false,
      headbutt,
      aimYaw: Math.atan2(-moveX, -moveZ),
    };
  }
}
