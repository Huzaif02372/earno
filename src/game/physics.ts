import { PlatformDef } from './types';

/**
 * Single source of truth for Hopper's 3D physics collider dimensions,
 * measured directly from buildHero() via THREE.Box3:
 *   - Feet soles rest strictly at local y = 0.0000
 *   - Torso/sneaker horizontal half-extent in side-scroll view = 0.53
 *   - Head/eye-dome height = 2.33 (collider height = 2.34)
 * Visual HeroRig is always positioned at (state.x, state.y, state.z) where
 * state.y is strictly feetY (the collider bottom).
 */
export const HERO_COLLIDER = {
  halfW: 0.53,
  halfD: 0.53,
  height: 2.34,
  footRatio: 0.76,
  centerOffsetY: 1.17, // height / 2
} as const;

/**
 * Exact outer half-extent of Mystery Box including top/bottom cyan & purple trims:
 *   boxGeo = 1.48 (half = 0.74), trimGeo height = 0.14 at y = ±0.72 (outer = ±0.79)
 */
export const MYSTERY_BOX_HALF = 0.79;

export const MAX_SUBSTEP_DIST = 0.12;
export const MAX_SUBSTEPS = 16;

export interface PhysicsPlatform {
  id: string;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  dx: number;
  dy: number;
  halfW: number;
  halfH: number;
  isOneWay: boolean;
  isGone: boolean;
}

export interface PhysicsBox {
  id: string;
  x: number;
  baseY: number;
}

export interface HeroPhysicsState {
  x: number;
  y: number; // feetY (exact bottom of collider)
  vx: number;
  vy: number;
  grounded: boolean;
  groundPlatformId: string | null;
  groundBoxId: string | null;
  jumpsUsed: number;
  doubleJumpAnimTimer: number;
  groundPoundState: 'none' | 'windup' | 'slam';
}

export interface MotionResult {
  landedOnPlatformId: string | null;
  landedOnBoxId: string | null;
  freshLanding: boolean;
  groundPoundLanded: boolean;
  groundPoundBoxId: string | null;
  ceilingBonk: boolean;
  hitBoxFromBelowId: string | null;
  shadowY: number;
}

/**
 * Determines which platforms are true one-way overhead shelves from actual
 * level geometry rather than style/height heuristics. Main-path platforms
 * (including gold moving platforms and high boss arenas) stay 100% solid on
 * all 4 sides so the player can never clip inside them from the side or bottom.
 */
export function computePlatformOneWayFlags(platforms: PlatformDef[]): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const p of platforms) {
    if (p.disappear || p.style === 'disappear') {
      map.set(p.id, true);
      continue;
    }
    const hasSupportUnder = platforms.some(
      (other) =>
        other.id !== p.id &&
        Math.abs(other.x - p.x) < (other.w + p.w) / 2 - 0.5 &&
        other.y + other.h / 2 < p.y - p.h / 2 - 0.5,
    );
    map.set(p.id, hasSupportUnder);
  }
  return map;
}

/**
 * Continuous substepped swept X/Y collision resolver shared by EarnOSEngine and
 * automated physics tests. Guarantees:
 *   - Feet never drop below the top surface of any platform or Mystery Box
 *   - Relative velocity (hero vy - platform vy) catches ascending platforms
 *     even when the hero is moving slowly upward near a jump apex
 *   - Solid platforms block full-height side penetration & exact head ceilings
 *   - Single authoritative highest landing surface per substep (no conflicts)
 *   - Grounded state & jumpsUsed reset strictly when resting on a valid surface
 */
export function resolveHeroMotion(
  state: HeroPhysicsState,
  platforms: PhysicsPlatform[],
  boxes: PhysicsBox[],
  dt: number,
  minWorldX: number,
): MotionResult {
  const wasGrounded = state.grounded;
  const prevGroundPlatId = state.groundPlatformId;
  const prevGroundBoxId = state.groundBoxId;

  const prevGroundPlat = prevGroundPlatId
    ? platforms.find((p) => p.id === prevGroundPlatId && !p.isGone) ?? null
    : null;
  const ridingPlat = wasGrounded && state.vy <= 0 && prevGroundPlat !== null;

  // Compute max per-frame travel (including moving platform displacement!)
  let maxPlatMove = 0;
  for (let i = 0; i < platforms.length; i++) {
    const p = platforms[i];
    if (p.isGone) continue;
    const pm = Math.max(Math.abs(p.dx), Math.abs(p.dy));
    if (pm > maxPlatMove) maxPlatMove = pm;
  }

  const moveDist = Math.max(Math.abs(state.vx * dt), Math.abs(state.vy * dt)) + maxPlatMove;
  const substeps = moveDist > MAX_SUBSTEP_DIST ? Math.min(MAX_SUBSTEPS, Math.ceil(moveDist / MAX_SUBSTEP_DIST)) : 1;
  const subDt = dt / substeps;

  const footHalfW = HERO_COLLIDER.halfW * HERO_COLLIDER.footRatio;
  const bodyHalfW = HERO_COLLIDER.halfW;
  const heroH = HERO_COLLIDER.height;

  let landedThisFrame = false;
  let activePlatId: string | null = null;
  let activeBoxId: string | null = null;
  let freshLanding = false;
  let groundPoundLanded = false;
  let groundPoundBoxId: string | null = null;
  let ceilingBonk = false;
  let hitBoxFromBelowId: string | null = null;
  let shadowY = -999;

  for (let step = 0; step < substeps; step++) {
    const prevFrac = step / substeps;
    const currFrac = (step + 1) / substeps;
    const prevX = state.x;
    const prevY = state.y;

    // 1. Carry player smoothly with the platform stood on during THIS substep
    if (ridingPlat && prevGroundPlat) {
      state.x += prevGroundPlat.dx / substeps;
      // Only carry upward/downward if still horizontally supported on that platform
      const platPrevX = prevGroundPlat.prevX + prevGroundPlat.dx * currFrac;
      if (Math.abs(state.x - platPrevX) <= prevGroundPlat.halfW + footHalfW) {
        state.y = prevGroundPlat.prevY + prevGroundPlat.dy * currFrac + prevGroundPlat.halfH;
      }
    }

    // 2. Integrate horizontal motion & resolve SOLID side walls BEFORE vertical landing check
    state.x += state.vx * subDt;
    if (state.x < minWorldX) {
      state.x = minWorldX;
      if (state.vx < 0) state.vx = 0;
    }

    // Integrate vertical motion
    state.y += state.vy * subDt;

    // Track highest surface underneath for contact shadow
    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      if (p.isGone) continue;
      const platX = p.prevX + p.dx * currFrac;
      const top = p.prevY + p.dy * currFrac + p.halfH;
      if (Math.abs(state.x - platX) < p.halfW + footHalfW && top <= state.y + 0.08 && top > shadowY) {
        shadowY = top;
      }
    }
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const bTop = b.baseY + MYSTERY_BOX_HALF;
      if (Math.abs(state.x - b.x) < MYSTERY_BOX_HALF + footHalfW && bTop <= state.y + 0.08 && bTop > shadowY) {
        shadowY = bTop;
      }
    }

    // 3. PASS Y-DOWN (Unified highest valid landing surface across platforms + Mystery Boxes)
    // Uses RELATIVE vertical velocity (hero vy - platform vy) so ascending moving platforms
    // always catch Hopper cleanly on top without ever clipping through feet!
    let bestPlat: PhysicsPlatform | null = null;
    let bestBox: PhysicsBox | null = null;
    let bestTop = -999;

    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      if (p.isGone) continue;
      const platX = p.prevX + p.dx * currFrac;
      const platPrevY = p.prevY + p.dy * prevFrac;
      const platCurrY = p.prevY + p.dy * currFrac;
      const prevTop = platPrevY + p.halfH;
      const currTop = platCurrY + p.halfH;
      const platVy = dt > 0 ? p.dy / dt : 0;
      const relVy = state.vy - platVy;

      const insideX = Math.abs(state.x - platX) < p.halfW + footHalfW;
      if (!insideX) continue;

      const isSameGround =
        (wasGrounded && p.id === prevGroundPlatId) ||
        (landedThisFrame && p.id === activePlatId);
      const sweptCross =
        relVy <= 0.01 &&
        prevY >= prevTop - 0.09 &&
        state.y <= currTop + 0.02;
      const stickMatch =
        isSameGround &&
        state.vy <= 0.01 &&
        prevY >= prevTop - 0.16 &&
        state.y <= currTop + 0.12;

      if ((sweptCross || stickMatch) && currTop > bestTop) {
        bestTop = currTop;
        bestPlat = p;
        bestBox = null;
      }
    }

    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const bTop = b.baseY + MYSTERY_BOX_HALF;
      const insideX = Math.abs(state.x - b.x) < MYSTERY_BOX_HALF + footHalfW;
      if (!insideX) continue;

      const isSameGround =
        (wasGrounded && b.id === prevGroundBoxId) ||
        (landedThisFrame && b.id === activeBoxId);
      const sweptCross =
        state.vy <= 0 &&
        prevY >= bTop - 0.09 &&
        state.y <= bTop + 0.02;
      const stickMatch =
        isSameGround &&
        state.vy <= 0 &&
        prevY >= bTop - 0.14 &&
        state.y <= bTop + 0.08;

      if ((sweptCross || stickMatch) && bTop > bestTop) {
        bestTop = bTop;
        bestPlat = null;
        bestBox = b;
      }
    }

    if (bestPlat) {
      state.y = bestTop;
      activePlatId = bestPlat.id;
      activeBoxId = null;
      landedThisFrame = true;
      if (state.groundPoundState === 'slam') {
        groundPoundLanded = true;
        state.groundPoundState = 'none';
      } else if (!wasGrounded) {
        freshLanding = true;
      }
      state.vy = 0;
      state.jumpsUsed = 0;
      state.doubleJumpAnimTimer = 0;
    } else if (bestBox) {
      state.y = bestTop;
      activePlatId = null;
      activeBoxId = bestBox.id;
      landedThisFrame = true;
      if (state.groundPoundState === 'slam') {
        state.groundPoundState = 'none';
        groundPoundBoxId = bestBox.id;
        state.vy = 9.5;
        state.jumpsUsed = 1;
        activeBoxId = null;
        landedThisFrame = false;
      } else {
        if (!wasGrounded) freshLanding = true;
        state.vy = 0;
        state.jumpsUsed = 0;
        state.doubleJumpAnimTimer = 0;
      }
    }

    // 4. Solid platform ceiling bonk (using exact HERO_COLLIDER.height) & full-height X side walls
    for (let i = 0; i < platforms.length; i++) {
      const p = platforms[i];
      if (p.isGone || p.isOneWay || p === bestPlat) continue;

      const platPrevX = p.prevX + p.dx * prevFrac;
      const platCurrX = p.prevX + p.dx * currFrac;
      const platPrevY = p.prevY + p.dy * prevFrac;
      const platCurrY = p.prevY + p.dy * currFrac;
      const top = platCurrY + p.halfH;
      const bot = platCurrY - p.halfH;
      const prevBot = platPrevY - p.halfH;

      const overlapX = Math.abs(state.x - platCurrX) < p.halfW + bodyHalfW;
      if (!overlapX) continue;

      // Exact head-to-ceiling collision
      if (state.vy > 0 && prevY + heroH <= prevBot + 0.14 && state.y + heroH >= bot) {
        state.y = bot - heroH;
        state.vy = -1.2;
        ceilingBonk = true;
        continue;
      }

      // Top-lip safety snap when descending onto the very corner of a solid platform
      if (state.vy <= 0 && state.y < top && state.y >= top - 0.09 && Math.abs(state.x - platCurrX) < p.halfW + footHalfW) {
        state.y = top;
        state.vy = 0;
        activePlatId = p.id;
        activeBoxId = null;
        landedThisFrame = true;
        if (!wasGrounded) freshLanding = true;
        state.jumpsUsed = 0;
        state.doubleJumpAnimTimer = 0;
        continue;
      }

      // Full vertical face wall collision (zero top/bottom corner blind zone!)
      if (state.y + heroH > bot + 0.001 && state.y < top - 0.001) {
        if (prevX <= platPrevX) {
          state.x = platCurrX - p.halfW - bodyHalfW;
          if (state.vx > 0) state.vx = 0;
        } else {
          state.x = platCurrX + p.halfW + bodyHalfW;
          if (state.vx < 0) state.vx = 0;
        }
      }
    }

    // 5. Solid Mystery Box ceiling bonk & full-height X side walls
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b === bestBox) continue;
      const bTop = b.baseY + MYSTERY_BOX_HALF;
      const bBot = b.baseY - MYSTERY_BOX_HALF;
      const overlapX = Math.abs(state.x - b.x) < MYSTERY_BOX_HALF + bodyHalfW;
      if (!overlapX) continue;

      if (state.vy > 0 && prevY + heroH <= bBot + 0.14 && state.y + heroH >= bBot) {
        state.y = bBot - heroH;
        state.vy = -1.6;
        hitBoxFromBelowId = b.id;
        continue;
      }

      if (state.y + heroH > bBot + 0.001 && state.y < bTop - 0.001) {
        if (prevX <= b.x) {
          state.x = b.x - MYSTERY_BOX_HALF - bodyHalfW;
          if (state.vx > 0) state.vx = 0;
        } else {
          state.x = b.x + MYSTERY_BOX_HALF + bodyHalfW;
          if (state.vx < 0) state.vx = 0;
        }
      }
    }

    // Update shadow after any snap
    if (bestPlat && bestTop > shadowY) shadowY = bestTop;
    if (bestBox && bestTop > shadowY) shadowY = bestTop;
  }

  // Final authoritative grounded state (never grounded in mid-air!)
  state.grounded = landedThisFrame;
  state.groundPlatformId = landedThisFrame ? activePlatId : null;
  state.groundBoxId = landedThisFrame ? activeBoxId : null;

  return {
    landedOnPlatformId: activePlatId,
    landedOnBoxId: activeBoxId,
    freshLanding,
    groundPoundLanded,
    groundPoundBoxId,
    ceilingBonk,
    hitBoxFromBelowId,
    shadowY,
  };
}
