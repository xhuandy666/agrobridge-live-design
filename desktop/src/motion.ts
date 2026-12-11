export const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export type Spring = {
  zeta?: number;
  response?: number;
  onUpdate: (value: number) => void;
  onDone?: () => void;
};

/** 带初始速度的弹簧求解器：从 from 出发、弹簧到 to，返回取消函数。 */
export function springTo(from: number, to: number, velocity: number, { zeta = 0.8, response = 0.4, onUpdate, onDone }: Spring) {
  if (reducedMotion()) {
    onUpdate(to);
    onDone?.();
    return () => {};
  }
  const omega = (2 * Math.PI) / response;
  let x = from;
  let v = velocity;
  let last = performance.now();
  let frame = 0;
  const step = (now: number) => {
    const dt = Math.min((now - last) / 1000, 1 / 30);
    last = now;
    for (let i = 0; i < 4; i++) {
      const h = dt / 4;
      v += (-omega * omega * (x - to) - 2 * zeta * omega * v) * h;
      x += v * h;
    }
    onUpdate(x);
    if (Math.abs(x - to) < 0.5 && Math.abs(v) < 10) {
      onUpdate(to);
      onDone?.();
      return;
    }
    frame = requestAnimationFrame(step);
  };
  frame = requestAnimationFrame(step);
  return () => cancelAnimationFrame(frame);
}

/** 动量投影：按指数衰减推算松手后的落点，再吸附到最近的目标。 */
export const project = (velocity: number, decelerationRate = 0.998) =>
  (velocity / 1000) * decelerationRate / (1 - decelerationRate);

/** 橡皮筋：越界越远，跟随越少。 */
export const rubberband = (overshoot: number, dimension: number, constant = 0.55) =>
  (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
