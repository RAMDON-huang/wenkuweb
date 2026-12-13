// ArchiveScrollSimulation physics, rubber-band clamping, and release velocity calculations.
import { clamp } from './shared.js';
import { cubicBezier } from '../motion.js';

/* ---------------- 动效：ArchiveScrollSimulation 物理仿真（3.2 六 Bug 修复）+ 420ms 归中 + 跨书棘轮震动 ---------------- */

const DRAG_RATE = 4.4;
const OMEGA = 12.0;
export const MIN_FLING_VEL = 50;
const SPRING_DISTANCE_EPS = 0.01; // 原实现 0.04 → 收紧到 0.01px
const SPRING_VELOCITY_EPS = 0.1; // px/s
export const VELOCITY_WINDOW_MS = 100; // 释放速度只回归最近 100ms
const PAUSE_DECAY_START_MS = 80; // 松手前停顿 >80ms 开始渐进清零
const PAUSE_DECAY_END_MS = 100; // 到 100ms 归零（“按停再松手”绝不误甩）
export const WHEEL_IDLE_MS = 100; // 触控板 wheel 闲置 100ms 后交给仿真收敛
export const BOUND_RUBBER_SLOTS = 8; // 越界橡胶阻尼渐近线（槽）

export const SHELF_PHYSICS = Object.freeze({
  dragRate: DRAG_RATE,
  omega: OMEGA,
  minimumVelocity: MIN_FLING_VEL,
  velocityWindowMs: VELOCITY_WINDOW_MS,
  pauseDecayStartMs: PAUSE_DECAY_START_MS,
  pauseDecayEndMs: PAUSE_DECAY_END_MS,
  wheelIdleMs: WHEEL_IDLE_MS,
  springDistanceEps: SPRING_DISTANCE_EPS,
  springVelocityEps: SPRING_VELOCITY_EPS,
});

/** 原版归中曲线 cubicBezier(0.2, 1.06, 0.35, 1)（取代手写正弦近似）。 */
export const SHELF_EASE = cubicBezier(0.2, 1.06, 0.35, 1);

/** 越界橡胶：拖到首/尾边界之外时只给轻阻尼拉扯。 */
export function rubberBand(over, asymptote = BOUND_RUBBER_SLOTS) {
  const x = Math.max(0, over);
  return x / (1 + x / asymptote);
}

/** 线性加权回归释放速度（px/s）；只在最近 100ms 窗口内采样，并按 age 线性衰减权重。 */
export function computeReleaseVelocity(samples, nowMs) {
  const pts = [];
  for (const s of samples) {
    const age = nowMs - s.t;
    if (age > VELOCITY_WINDOW_MS || age < 0) continue;
    pts.push({ x: s.x, t: s.t, w: Math.max(0.05, 1 - age / VELOCITY_WINDOW_MS) });
  }
  if (pts.length < 2) return 0;
  let sw = 0;
  let st = 0;
  let sx = 0;
  for (const p of pts) {
    sw += p.w;
    st += p.w * p.t;
    sx += p.w * p.x;
  }
  const tm = st / sw;
  const xm = sx / sw;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    const dt = p.t - tm;
    num += p.w * dt * (p.x - xm);
    den += p.w * dt * dt;
  }
  if (den <= 1e-9) return 0;
  return (num / den) * 1000;
}

/** 松手前停顿渐进清零：<=80ms 不衰减；80→100ms 线性归零；>=100ms 恒为 0。 */
export function decayReleaseVelocity(velocity, pauseMs) {
  if (!Number.isFinite(pauseMs) || pauseMs <= PAUSE_DECAY_START_MS) return velocity;
  const k = clamp(
    1 - (pauseMs - PAUSE_DECAY_START_MS) / (PAUSE_DECAY_END_MS - PAUSE_DECAY_START_MS),
    0,
    1
  );
  return velocity * k;
}


export function createShelfSimulation({ position, velocity, pitch, count = 2, repeatFill = true }) {
  const posPx = position * pitch;
  const minPx = 0;
  const maxPx = repeatFill ? Number.POSITIVE_INFINITY : Math.max(0, count - 1) * pitch;
  const speed = Math.abs(velocity);
  const directional = speed >= MIN_FLING_VEL;
  const release = directional ? velocity : 0;

  let destPx = Math.round((posPx + release / DRAG_RATE) / pitch) * pitch;
  if (directional && (destPx - posPx) * Math.sign(release) < speed / OMEGA) {
    const runway = posPx + release / OMEGA;
    destPx = (release > 0 ? Math.ceil(runway / pitch) : Math.floor(runway / pitch)) * pitch;
  }
  let constrained = false;
  if (!repeatFill) {
    const bounded = clamp(destPx, minPx, maxPx);
    constrained = Math.abs(bounded - destPx) > 1e-6;
    destPx = bounded;
  }
  const targetFocus = destPx / pitch;

  const handoffSpeed = pitch * 4;
  const coastDuration =
    directional && speed > handoffSpeed ? Math.log(speed / handoffSpeed) / DRAG_RATE : 0;
  const coastExp = Math.exp(-DRAG_RATE * coastDuration);
  const handoffPos = posPx + (release / DRAG_RATE) * (1 - coastExp);
  const handoffVel = release * coastExp;

  // 3.2-1：严格 3*(dest-handoffPos)/handoffVel，不做 [0.06,0.6] 钳制。
  let landingDuration =
    directional && Math.abs(handoffVel) > 1e-6
      ? (3 * (destPx - handoffPos)) / handoffVel
      : 0;
  const directionalDistanceOk =
    directional &&
    Math.abs(handoffVel) > 1e-6 &&
    (destPx - handoffPos) * handoffVel > 0 &&
    Math.abs(destPx - handoffPos) > 1e-6 &&
    landingDuration > 1e-6;
  // 3.2-2：边界截断后（或负时长 / 异号 / 同向距离不足）→ 带初速临界阻尼弹簧停在边界。
  let boundaryFallback = false;
  let springStartTime = 0; // 弹簧相位起点（秒）：高速先滑行再截停
  let springX0 = posPx;
  let springV0 = 0;
  if (!repeatFill && constrained && !directionalDistanceOk) {
    // 目标被 [minPx, maxPx] 截断且三次落位不可用（含负时长/异号）：
    // 绝不拿负号代进 landingDuration 再钳成 60ms。直接从当前位置起临界阻尼，
    // 初速按 ω·距离 封顶且只许朝目标方向，保证单调停到边界、不会先冲过再倒弹。
    boundaryFallback = true;
    landingDuration = 0;
    springStartTime = 0;
    springX0 = posPx;
    const reach = destPx - posPx;
    const cap = Math.abs(OMEGA * reach);
    let v0 = clamp(release, -cap, cap);
    if (v0 * reach < 0) v0 = 0;
    springV0 = v0;
  } else if (!directionalDistanceOk) {
    if (directional && Math.abs(handoffVel) > 1e-6) {
      // 交接速度已存在但三次落位不可用：从交接点起用带初速弹簧停到目标
      boundaryFallback = true;
      springStartTime = coastDuration;
      springX0 = handoffPos;
      springV0 = handoffVel;
    } else {
      // 低速松手：原版 SpringSimulation(position, target, 0)
      springStartTime = 0;
      springX0 = posPx;
      springV0 = 0;
    }
    landingDuration = 0;
  }

  const startMs = typeof performance !== 'undefined' ? performance.now() : 0;

  const evalAt = (nowMs) => {
    const t = Math.max(0, (nowMs - startMs) / 1000);
    if (landingDuration > 0) {
      if (t >= coastDuration + landingDuration) {
        return { focus: targetFocus, velocity: 0, px: destPx, done: true, phase: 'landed' };
      }
      if (t < coastDuration) {
        const exp = Math.exp(-DRAG_RATE * t);
        return {
          focus: (posPx + (release / DRAG_RATE) * (1 - exp)) / pitch,
          velocity: release * exp,
          done: false,
          phase: 'coast',
        };
      }
      const rem = clamp(1 - (t - coastDuration) / landingDuration, 0, 1);
      const x = destPx - (destPx - handoffPos) * rem * rem * rem;
      return {
        focus: x / pitch,
        velocity: handoffVel * rem * rem,
        done: false,
        phase: 'landing',
        duration: { coast: coastDuration, landing: landingDuration },
      };
    }
    // 弹簧相位之前仍沿用指数摩擦滑行（交接点位置/速度一致）
    if (t < springStartTime) {
      const exp = Math.exp(-DRAG_RATE * t);
      return {
        focus: (posPx + (release / DRAG_RATE) * (1 - exp)) / pitch,
        velocity: release * exp,
        done: false,
        phase: 'coast',
        duration: { coast: springStartTime, landing: 0 },
      };
    }
    // 临界阻尼弹簧（ω=12）：x(t)=dest+(A+Bτ)e^(-ωτ)
    const tau = Math.max(0, t - springStartTime);
    const a = springX0 - destPx;
    const b = springV0 + OMEGA * a;
    const env = Math.exp(-OMEGA * tau);
    let x = destPx + (a + b * tau) * env;
    let v = (b - OMEGA * (a + b * tau)) * env;
    const settled =
      Math.abs(x - destPx) <= SPRING_DISTANCE_EPS && Math.abs(v) <= SPRING_VELOCITY_EPS;
    if (settled) {
      x = destPx;
      v = 0;
    }
    return {
      focus: x / pitch,
      velocity: v,
      done: settled,
      phase: 'spring',
      boundaryFallback,
      duration: { coast: springStartTime, landing: 0, spring: tau },
    };
  };

  return {
    targetFocus,
    destPx,
    pitch,
    coastDuration,
    landingDuration,
    handoffPos,
    handoffVel,
    boundaryFallback,
    constrained,
    startMs,
    isSpring: landingDuration === 0,
    evalAt,
    /**
     * 数值采样：给定毫秒时间数组，返回 focus/velocity/done。
     * 验收脚本用它做 C¹、单调性、终点零速度/零加速度断言。
     */
    sample(timesMs) {
      return timesMs.map((ms) => {
        const row = evalAt(startMs + ms);
        return { tMs: ms, focus: row.focus, velocity: row.velocity, done: row.done };
      });
    },
    /** 终点时间（秒，粗估：三次落位精确；弹簧给收敛时刻）。 */
    endTime() {
      if (landingDuration > 0) return coastDuration + landingDuration;
      let t = 0;
      for (let i = 1; i <= 600; i += 1) {
        t = i / 100;
        const row = evalAt(startMs + t * 1000);
        if (row.done) return t;
      }
      return 6;
    },
  };
}

