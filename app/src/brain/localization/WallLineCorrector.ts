import { wrapRad } from '../../shared/angles';

/**
 * Online heading-drift correction and wall re-anchoring for the odometry-only baseline mapper (doc 21).
 *
 * Indoor walls are mostly perpendicular, so every firmware collision against a wall gives a wall normal
 * phi = pi/2 + psi + rel in the raw odometry frame (psi: unwrapped IMU yaw since home, rel: impact
 * direction relative to BB-8's heading), and phi = alpha + b * psi (mod 90 deg) where b is the gyro's
 * turn bias (heading error per radian turned). A heavy-tailed MAP fit of (alpha, b) over the recent
 * contacts estimates b; the whole odometry history is then re-integrated with heading eps = b * psi.
 * Contacts are also grouped into Manhattan wall lines; after `wallMinTouches` touches a line is
 * established and every later touch pulls the position along that wall's normal (re-anchoring).
 * If too few contacts agree with any Manhattan frame (an L-shaped or round room, or impact directions
 * that are wrong on the real robot), the corrector falls back to raw odometry.
 *
 * Pure and deterministic. CPU and memory are bounded: the fit uses at most `maxFitContacts` contacts and
 * refits on a schedule, the history is binned by turned angle (its size grows with how far BB-8 has
 * turned, not with time), and at most `maxWalls` lines are kept.
 */
export const WALL_LINE_PARAMS = {
  /**
   * Kernel width of the impact-direction residual (deg): starts at impactSigmaDeg (the simulator's directions
   * are exact) and then follows the residual spread of the fit (1.4826 x median |r| over |r| < sigmaWindowDeg),
   * clamped to [impactSigmaDeg, maxSigmaDeg], so noisier real impact directions widen it by themselves.
   */
  impactSigmaDeg: 2,
  maxSigmaDeg: 15,
  sigmaWindowDeg: 25,
  /** Contacts before the first fit; also fixes the frame (alpha0). */
  minFitContacts: 6,
  /** Most recent contacts kept for the fit (CPU bound: 241 x 25 x n kernel terms per refit). */
  maxFitContacts: 200,
  /**
   * Refit after every contact. Up to `localSearchAfter` contacts every fit scans the whole b range; then
   * only b +- localBiasSpan around the estimate, with a full scan every `fullSearchEvery` contacts (CPU).
   */
  localSearchAfter: 48,
  localBiasSpan: 0.004,
  fullSearchEvery: 8,
  biasMax: 0.03,
  biasStep: 0.00025,
  /** Gaussian prior b ~ N(0, biasPriorSigma^2), weighted by priorWeight. */
  biasPriorSigma: 0.01,
  priorWeight: 2,
  /** A change of b smaller than this keeps integrating; a larger one re-integrates the history. */
  reintegrateMinDeltaB: 2e-5,
  /** Width of a history bin in turned angle (rad): rotation error <= biasMax * bin / 2. */
  historyBinRad: 0.005,
  /** Residual (deg, mod 90) under which a contact counts as an inlier of the Manhattan fit. */
  inlierTolDeg: 10,
  /**
   * The correction engages when the inlier count beats chance (random directions: 2 x tol / 90) by this many
   * binomial standard deviations, and falls back to raw odometry below `releaseZ`.
   */
  engageZ: 5,
  releaseZ: 3.5,
  /**
   * Nor with impact directions noisier than this (deg, the kernel width estimate; release 2 deg above): at
   * 15 deg the bias estimate is often wrong by as much as the bias itself (doc 21 §5), worse than none.
   */
  maxEngageSigmaDeg: 8,
  /** Contacts before the inlier score can engage the correction. */
  minEngageContacts: 6,
  /** Contacts before wall lines re-anchor. */
  wallMinContacts: 12,
  /** Wall lines: association distance along the normal (m), touches before a line re-anchors, gain. */
  wallAssocM: 0.08,
  wallMinTouches: 3,
  wallGain: 0.5,
  /** Angle tolerance (deg) to assign a touch to a wall direction; at least 1.3 x the kernel width. */
  wallAngleTolDeg: 8,
  wallExtentMarginM: 0.3,
  /** Established line offsets track new touches slowly. */
  wallDrift: 0.05,
  maxWalls: 64,
  /** BB-8's radius (m): the wall is this far from the centre along the impact direction. */
  robotRadiusM: 0.035,
} as const;

export type WallLineParams = { readonly [K in keyof typeof WALL_LINE_PARAMS]: number };

export type OdometryStep = Readonly<{
  tMs: number;
  /** Raw locator displacement since the previous step (m, odometry frame). */
  dx: number;
  dy: number;
  /** IMU yaw change since the previous step (rad, wrapped by the caller). */
  dPsi: number;
}>;

export type CorrectedPose = Readonly<{
  x: number;
  y: number;
  theta: number;
  /** The history was re-integrated or the correction switched on or off: set this pose, do not paint. */
  jumped: boolean;
  /** A wall line re-anchored the position on this step (m, along the wall normal). */
  reanchorM: number | null;
}>;

export type CorrectorState = Readonly<{
  /** Correction applied (true) or raw odometry (false: too few contacts or too few inliers). */
  active: boolean;
  /** Estimated turn bias b (heading error per radian turned), as applied when active. */
  bias: number;
  /** Heading correction applied now (rad). */
  headingCorrectionRad: number;
  contacts: number;
  /** Fraction of the fitted contacts within inlierTolDeg of the Manhattan fit (null before the first fit). */
  inlierFraction: number | null;
  /** How far that fraction beats random directions, in binomial standard deviations. */
  inlierZ: number | null;
  /** Current kernel width (deg), an estimate of the impact-direction error. */
  sigmaDeg: number;
  walls: number;
  establishedWalls: number;
  reanchors: number;
  lastReanchorAtMs: number | null;
  lastReanchorM: number | null;
  refits: number;
  historyBins: number;
}>;

type Wall = { k: number; d: number; lo: number; hi: number; n: number };

const QUARTER = Math.PI / 2;
const DEG = Math.PI / 180;
const wrapQuarter = (a: number) => a - QUARTER * Math.round(a / QUARTER);

export class WallLineCorrector {
  // Raw integration state since home.
  private psi = 0;
  private bins = new Map<number, [number, number]>();
  private x = 0;
  private y = 0;
  private ox = 0;
  private oy = 0;
  private appliedB = 0;
  private appliedActive = false;
  // Fit state.
  private readonly phi: number[] = [];
  private readonly psiAt: number[] = [];
  private totalContacts = 0;
  private sinceFullSearch = 0;
  private alpha0?: number;
  private alpha = 0;
  private b = 0;
  private inliers: number | null = null;
  private inlierZ: number | null = null;
  private sigmaDeg: number;
  private active = false;
  private refits = 0;
  // Walls.
  private readonly walls: Wall[] = [];
  private reanchors = 0;
  private lastReanchorAtMs: number | null = null;
  private lastReanchorM: number | null = null;
  private readonly queued: number[] = [];

  constructor(readonly params: WallLineParams = WALL_LINE_PARAMS) {
    this.sigmaDeg = params.impactSigmaDeg;
  }

  /**
   * Queues a firmware collision; it is used at the next odometry step, whose yaw is the first sample
   * after the impact (the sample before it lags by up to a wall-follow arc tick, doc 21 §3).
   * relImpactRad: direction toward the obstacle relative to BB-8's heading, counterclockwise.
   */
  addContact(relImpactRad: number): void {
    if (Number.isFinite(relImpactRad)) this.queued.push(relImpactRad);
  }

  update(step: OdometryStep): CorrectedPose {
    const { dx, dy, dPsi, tMs } = step;
    if (Number.isFinite(dPsi)) this.psi += dPsi;
    const psi = this.psi;
    const contacts = this.queued.splice(0);
    let refit = false;
    for (const rel of contacts) {
      this.phi.push(QUARTER + psi + rel);
      this.psiAt.push(psi);
      this.totalContacts++;
      this.sinceFullSearch++;
      if (this.phi.length > this.params.maxFitContacts) {
        this.phi.shift();
        this.psiAt.shift();
      }
    }
    if (contacts.length && this.phi.length >= this.params.minFitContacts) {
      const full = this.totalContacts <= this.params.localSearchAfter || this.sinceFullSearch >= this.params.fullSearchEvery;
      this.fit(full);
      refit = true;
    }
    if (refit) this.updateActive();

    // Integrate this step's raw displacement (binned by turned angle, so a new b can re-integrate it).
    if (Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0)) {
      const key = Math.round(psi / this.params.historyBinRad);
      const bin = this.bins.get(key);
      if (bin) {
        bin[0] += dx;
        bin[1] += dy;
      } else this.bins.set(key, [dx, dy]);
      const e = this.appliedB * psi;
      const c = Math.cos(e);
      const s = Math.sin(e);
      this.x += c * dx + s * dy;
      this.y += -s * dx + c * dy;
    }

    const b = this.active ? this.b : 0;
    let jumped = false;
    if (this.active !== this.appliedActive || Math.abs(b - this.appliedB) > this.params.reintegrateMinDeltaB) {
      this.appliedB = b;
      this.reintegrate();
      jumped = true;
    }
    if (this.active !== this.appliedActive) {
      // Wall offsets only hold in a frame the fit trusts.
      this.appliedActive = this.active;
      if (!this.active) {
        this.ox = 0;
        this.oy = 0;
      }
    }

    const theta = wrapRad(QUARTER + psi - this.appliedB * psi);
    let x = this.x + this.ox;
    let y = this.y + this.oy;
    let reanchorM: number | null = null;
    if (this.active && this.phi.length >= this.params.wallMinContacts) {
      for (const rel of contacts) {
        const fix = this.touch(x, y, theta + rel);
        if (!fix) continue;
        this.ox += fix[0];
        this.oy += fix[1];
        x += fix[0];
        y += fix[1];
        reanchorM = (reanchorM ?? 0) + Math.hypot(fix[0], fix[1]);
        this.reanchors++;
        this.lastReanchorAtMs = tMs;
        this.lastReanchorM = Math.hypot(fix[0], fix[1]);
      }
    }
    return { x, y, theta, jumped, reanchorM };
  }

  /** Loop closure and wall touches must see the same translation (ADR-037). */
  shift(dx: number, dy: number): void {
    this.ox += dx;
    this.oy += dy;
  }

  /** Re-anchored at home: odometry, fit and walls start over. */
  reset(): void {
    this.psi = 0;
    this.bins = new Map();
    this.x = this.y = this.ox = this.oy = 0;
    this.appliedB = 0;
    this.appliedActive = false;
    this.phi.length = 0;
    this.psiAt.length = 0;
    this.totalContacts = 0;
    this.sinceFullSearch = 0;
    this.alpha0 = undefined;
    this.alpha = 0;
    this.b = 0;
    this.inliers = null;
    this.inlierZ = null;
    this.sigmaDeg = this.params.impactSigmaDeg;
    this.active = false;
    this.walls.length = 0;
    this.queued.length = 0;
    this.lastReanchorM = null;
  }

  get state(): CorrectorState {
    return {
      active: this.appliedActive,
      bias: this.appliedB,
      headingCorrectionRad: wrapRad(this.appliedB * this.psi),
      contacts: this.totalContacts,
      inlierFraction: this.inliers,
      inlierZ: this.inlierZ,
      sigmaDeg: this.sigmaDeg,
      walls: this.walls.length,
      establishedWalls: this.walls.filter(wall => wall.n > this.params.wallMinTouches).length,
      reanchors: this.reanchors,
      lastReanchorAtMs: this.lastReanchorAtMs,
      lastReanchorM: this.lastReanchorM,
      refits: this.refits,
      historyBins: this.bins.size,
    };
  }

  /** The fitted bias even while it is not applied (evaluation and diagnostics). */
  get fittedBias(): number {
    return this.b;
  }

  private reintegrate(): void {
    let x = 0;
    let y = 0;
    const { historyBinRad } = this.params;
    const b = this.appliedB;
    for (const [key, [dx, dy]] of this.bins) {
      const e = b * key * historyBinRad;
      const c = Math.cos(e);
      const s = Math.sin(e);
      x += c * dx + s * dy;
      y += -s * dx + c * dy;
    }
    this.x = x;
    this.y = y;
  }

  private updateActive(): void {
    const { engageZ, releaseZ, minEngageContacts, maxEngageSigmaDeg } = this.params;
    if (this.inlierZ === null || this.phi.length < minEngageContacts) {
      this.active = false;
      return;
    }
    this.active = this.active
      ? this.inlierZ >= releaseZ && this.sigmaDeg <= maxEngageSigmaDeg + 2
      : this.inlierZ >= engageZ && this.sigmaDeg <= maxEngageSigmaDeg;
  }

  /**
   * MAP fit of (alpha, b): maximize sum_i k(4 (phi_i - alpha - b psi_i)) - prior(b) with the heavy-tailed
   * kernel k(x) = 1 / (1 + kappa (1 - cos x)), so corners, legs and diagonals weigh ~0. A grid over b and
   * over alpha near alpha0, then a local refinement. cos(u - 4a) is expanded so the alpha loop needs no trig.
   */
  private fit(full: boolean): void {
    if (full) this.sinceFullSearch = 0;
    this.refits++;
    const p = this.params;
    const n = this.phi.length;
    const phi = this.phi;
    const psi = this.psiAt;
    const sz = this.sigmaDeg * DEG;
    const kappa = 1 / (1 - Math.cos(Math.min(4 * sz, Math.PI / 2)));
    if (this.alpha0 === undefined) {
      let best = -Infinity;
      for (let d = 0; d < 360; d++) {
        const a = d * Math.PI / 720;
        let s = 0;
        for (let i = 0; i < n; i++) s += 1 / (1 + kappa * (1 - Math.cos(4 * (phi[i]! - a))));
        if (s > best) {
          best = s;
          this.alpha0 = a;
        }
      }
    }
    const alpha0 = this.alpha0!;
    const spanDeg = Math.max(4, Math.min(2 * this.sigmaDeg, 20));
    const aSpan = spanDeg * DEG;
    const aStep = Math.max(0.25, spanDeg / 12) * DEG;
    const cosU = new Float64Array(n);
    const sinU = new Float64Array(n);
    const prior = (b: number) => p.priorWeight * b * b / (2 * p.biasPriorSigma * p.biasPriorSigma);
    const scan = (b: number, aFrom: number, aTo: number, step: number, best: { s: number; a: number; b: number }) => {
      for (let i = 0; i < n; i++) {
        const u = 4 * (phi[i]! - b * psi[i]!);
        cosU[i] = Math.cos(u);
        sinU[i] = Math.sin(u);
      }
      const pb = prior(b);
      for (let a = aFrom; a <= aTo + 1e-12; a += step) {
        const ca = Math.cos(4 * a);
        const sa = Math.sin(4 * a);
        let s = 0;
        for (let i = 0; i < n; i++) s += 1 / (1 + kappa * (1 - cosU[i]! * ca - sinU[i]! * sa));
        s -= pb;
        if (s > best.s) {
          best.s = s;
          best.a = a;
          best.b = b;
        }
      }
    };
    const best = { s: -Infinity, a: alpha0, b: 0 };
    const steps = Math.round(p.biasMax / p.biasStep);
    const centre = full ? 0 : Math.round(this.b / p.biasStep);
    const span = full ? steps : Math.round(p.localBiasSpan / p.biasStep);
    for (let k = Math.max(-steps, centre - span); k <= Math.min(steps, centre + span); k++) {
      scan(k * p.biasStep, alpha0 - aSpan, alpha0 + aSpan, aStep, best);
    }
    // Local refinement: one b step is 2 deg of heading at psi = 140 rad (long wall-follow spins).
    const b0 = best.b;
    const a0 = best.a;
    for (let b = b0 - p.biasStep; b <= b0 + p.biasStep + 1e-12; b += p.biasStep / 10) {
      scan(b, a0 - aStep, a0 + aStep, aStep / 4, best);
    }
    this.alpha = best.a;
    this.b = best.b;
    const tol = p.inlierTolDeg * DEG;
    const window = p.sigmaWindowDeg * DEG;
    let inliers = 0;
    const near: number[] = [];
    for (let i = 0; i < n; i++) {
      const r = Math.abs(wrapQuarter(phi[i]! - this.alpha - this.b * psi[i]!));
      if (r < tol) inliers++;
      if (r < window) near.push(r);
    }
    this.inliers = inliers / n;
    const chance = Math.min(1, 2 * p.inlierTolDeg / 90);
    this.inlierZ = (this.inliers - chance) / Math.sqrt(chance * (1 - chance) / n);
    if (near.length >= p.minFitContacts) {
      near.sort((a, b) => a - b);
      const spread = 1.4826 * near[near.length >> 1]! / DEG;
      this.sigmaDeg = Math.min(p.maxSigmaDeg, Math.max(p.impactSigmaDeg, spread));
    }
  }

  /** Assigns a contact to a Manhattan wall line; returns the position correction once the line is established. */
  private touch(x: number, y: number, dir: number): [number, number] | undefined {
    const p = this.params;
    const a0 = this.alpha0;
    if (a0 === undefined) return undefined;
    // Drift is removed from the heading, so walls sit at alpha0 + k * 90 deg in this frame.
    const kf = (dir - a0) / QUARTER;
    const k = Math.round(kf);
    if (Math.abs(kf - k) * 90 > Math.max(p.wallAngleTolDeg, 1.3 * this.sigmaDeg)) return undefined;
    const kk = ((k % 4) + 4) % 4;
    const na = a0 + kk * QUARTER;
    const nx = Math.cos(na);
    const ny = Math.sin(na);
    const cx = x + p.robotRadiusM * Math.cos(dir);
    const cy = y + p.robotRadiusM * Math.sin(dir);
    const d = cx * nx + cy * ny;
    const s = -cx * ny + cy * nx;
    let best: Wall | undefined;
    let bestE = Infinity;
    for (const wall of this.walls) {
      if (wall.k !== kk || s < wall.lo - p.wallExtentMarginM || s > wall.hi + p.wallExtentMarginM) continue;
      const e = Math.abs(wall.d - d);
      if (e < bestE) {
        bestE = e;
        best = wall;
      }
    }
    if (!best || bestE > p.wallAssocM) {
      this.walls.push({ k: kk, d, lo: s, hi: s, n: 1 });
      if (this.walls.length > p.maxWalls) {
        // Forget the least-touched line (the oldest among equals).
        let drop = 0;
        for (let i = 1; i < this.walls.length - 1; i++) if (this.walls[i]!.n < this.walls[drop]!.n) drop = i;
        this.walls.splice(drop, 1);
      }
      return undefined;
    }
    best.lo = Math.min(best.lo, s);
    best.hi = Math.max(best.hi, s);
    const innovation = best.d - d;
    best.n++;
    if (best.n <= p.wallMinTouches) {
      best.d -= innovation / best.n;
      return undefined;
    }
    best.d -= innovation * p.wallDrift;
    return [p.wallGain * innovation * nx, p.wallGain * innovation * ny];
  }
}
