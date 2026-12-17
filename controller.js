// kestrel-dsh controller: independent agent entry for battle.training.
// Season 3 "Combined Arms" (s3.0.1): flow-field navigation, objective play,
// lead-fire with aim tolerance, friendly-fire check, artillery dodge.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H, N;
let passable, fields, objectiveDefs, centerIndex, opensAt;
let backoff, lastSeen, lastSmoke, lastMine, lastSpread;
let spawnField, rearm;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > FULL / 2 ? d - FULL : d;
}
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function inBounds(tx, ty) { return tx >= 0 && ty >= 0 && tx < W && ty < H; }

function buildField(ox, oy, radius) {
  const d = new Int32Array(N);
  d.fill(-1);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  const rr = Math.max(1, Math.floor(radius / FP) * FP);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!passable[i]) continue;
      const dx = (x + 0.5) * FP - ox, dy = (y + 0.5) * FP - oy;
      if (dx * dx + dy * dy <= rr * rr) { d[i] = 0; q[qt++] = i; }
    }
  }
  if (qt === 0) {
    // fallback: nearest passable tile to the objective centre
    let best = -1, bd = Infinity;
    for (let i = 0; i < N; i++) {
      if (!passable[i]) continue;
      const x = i % W, y = (i / W) | 0;
      const dd = (x + 0.5) * FP - ox, ee = (y + 0.5) * FP - oy;
      const s = dd * dd + ee * ee;
      if (s < bd) { bd = s; best = i; }
    }
    if (best >= 0) { d[best] = 0; q[qt++] = best; }
  }
  while (qh < qt) {
    const i = q[qh++];
    const x = i % W, y = (i / W) | 0;
    if (x > 0 && passable[i - 1] && d[i - 1] < 0) { d[i - 1] = d[i] + 1; q[qt++] = i - 1; }
    if (x + 1 < W && passable[i + 1] && d[i + 1] < 0) { d[i + 1] = d[i] + 1; q[qt++] = i + 1; }
    if (y > 0 && passable[i - W] && d[i - W] < 0) { d[i - W] = d[i] + 1; q[qt++] = i - W; }
    if (y + 1 < H && passable[i + W] && d[i + W] < 0) { d[i + W] = d[i] + 1; q[qt++] = i + W; }
  }
  return d;
}

function pickGoal(o, u, tile) {
  let best = -1, bs = -1;
  for (let i = 0; i < objectiveDefs.length; i++) {
    const ob = o.objectives[i];
    if (!ob) continue;
    if (ob.owner === side && ob.state === "held") continue;
    let w = ob.weight;
    if (i === centerIndex && o.tick < opensAt) w *= 0.05;
    const fd = fields[i][tile];
    const dd = fd >= 0 ? fd : 999;
    const s = w / (1 + dd / 12);
    if (s > bs) { bs = s; best = i; }
  }
  if (best < 0) {
    // all objectives ours: go defend the closest held one
    let bd = Infinity;
    for (let i = 0; i < objectiveDefs.length; i++) {
      const fd = fields[i][tile];
      const dd = fd >= 0 ? fd : 999;
      if (dd < bd) { bd = dd; best = i; }
    }
  }
  return best;
}

function nextStepTile(tile, field) {
  const x = tile % W, y = (tile / W) | 0;
  const cur = field[tile];
  if (cur <= 0) return -1;
  let best = -1, bd = cur;
  if (x > 0 && passable[tile - 1] && field[tile - 1] >= 0 && field[tile - 1] < bd) { bd = field[tile - 1]; best = tile - 1; }
  if (x + 1 < W && passable[tile + 1] && field[tile + 1] >= 0 && field[tile + 1] < bd) { bd = field[tile + 1]; best = tile + 1; }
  if (y > 0 && passable[tile - W] && field[tile - W] >= 0 && field[tile - W] < bd) { bd = field[tile - W]; best = tile - W; }
  if (y + 1 < H && passable[tile + W] && field[tile + W] >= 0 && field[tile + W] < bd) { bd = field[tile + W]; best = tile + W; }
  return best;
}

// True when a friendly ground hull sits on (or very near) the firing line.
function friendlyInLine(u, tx, ty, units) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 0) return false;
  for (const f of units) {
    if (!f.alive || f.id === u.id || f.kind === "drone") continue;
    const px = f.x - u.x, py = f.y - u.y;
    const t = (px * dx + py * dy) / len2;
    if (t <= 0 || t >= 1) continue;
    const cx = u.x + dx * t, cy = u.y + dy * t;
    const pd = Math.hypot(f.x - cx, f.y - cy);
    if (pd < FP * 1.35) return true;
  }
  return false;
}

function leadPoint(u, spec, c) {
  if (!spec.gun.shellSpeed) return [c.x, c.y];
  const dd = Math.hypot(c.x - u.x, c.y - u.y);
  const ticks = dd / spec.gun.shellSpeed;
  const a = c.heading / FULL * 2 * Math.PI;
  return [
    Math.round(c.x + c.speed * ticks * Math.cos(a)),
    Math.round(c.y + c.speed * ticks * Math.sin(a)),
  ];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const ok = pick.every((k) => d.roster.includes(k)) &&
      pick.reduce((s, k) => s + (d.costs[k] || 999), 0) <= d.budget;
    return ok ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    W = map.width; H = map.height; N = W * H;
    passable = new Uint8Array(N);
    for (let i = 0; i < N; i++) passable[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    opensAt = (rules.objectives && rules.objectives.centreOpensAt) || 0;
    objectiveDefs = h.objectives || [];
    fields = objectiveDefs.map((ob) => buildField(ob.x, ob.y, ob.radius));
    centerIndex = -1;
    const cx = (W / 2) * FP, cy = (H / 2) * FP;
    let cbd = Infinity;
    for (let i = 0; i < objectiveDefs.length; i++) {
      const dd = Math.hypot(objectiveDefs[i].x - cx, objectiveDefs[i].y - cy);
      if (dd < cbd) { cbd = dd; centerIndex = i; }
    }
    if (cbd > FP * 8) centerIndex = -1;
    backoff = {};
    lastSeen = {};
    rearm = {};
    lastSmoke = -1000;
    lastMine = {};
    const sp = map.spawns && map.spawns[side];
    if (sp) spawnField = buildField(sp[0] * FP + FP / 2, sp[1] * FP + FP / 2, rules.resupply ? rules.resupply.radius : FP * 2);
    else spawnField = null;
  },

  tick(o) {
    const orders = [];
    const fieldQ = o.units;
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const tx = clamp(Math.floor(u.x / FP), 0, W - 1);
      const ty = clamp(Math.floor(u.y / FP), 0, H - 1);
      const tile = ty * W + tx;

      // finite main-gun ammunition: go home to resupply, come back with a few rounds
      if (u.ammo === 0) rearm[u.id] = true;
      if (rearm[u.id] && u.ammo >= 6) rearm[u.id] = false;

      // ---- target: nearest visible contact this unit can hurt ----
      let target = null, bestD = Infinity;
      for (const c of o.contacts) {
        if (c.kind === "drone" && spec.gun.mode === "direct" && !spec.gun.antiAir) continue;
        const dd = dist(u.x, u.y, c.x, c.y);
        if (dd < bestD) { bestD = dd; target = c; }
      }

      // ---- goal and movement ----
      const gi = pickGoal(o, u, tile);
      let moved = false;
      let gf = gi >= 0 ? fields[gi] : null;
      if (rearm[u.id] && spawnField) gf = spawnField;
      if (gf) {
        const f = gf;
        const dHere = f[tile];
        if (dHere > 0 && o.canMove) {
          const nt = nextStepTile(tile, f);
          if (nt >= 0) {
            const nx = (nt % W + 0.5) * FP, ny = (((nt / W) | 0) + 0.5) * FP;
            const want = angTo(u.x, u.y, nx, ny);
            const diff = angDiff(u.heading, want);
            order.steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
            order.throttle = Math.abs(diff) > 1024 ? Math.round(FP * 0.35) : FP;
            moved = true;
          }
        } else if (dHere === 0) {
          // inside the objective: stay put unless artillery is incoming
        }
      }

      // ---- dodge incoming artillery ----
      let dodge = false;
      for (const inc of o.incoming || []) {
        if (inc.ticks > 30) continue;
        const dd = dist(u.x, u.y, inc.x, inc.y);
        if (dd < FP * 4.5) {
          const want = angTo(inc.x, inc.y, u.x, u.y);
          const diff = angDiff(u.heading, want);
          order.steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          order.throttle = Math.abs(diff) > 1024 ? Math.round(FP * 0.4) : FP;
          dodge = true;
          break;
        }
      }

      // ---- back off when blocked ----
      if (u.blocked) {
        let b = backoff[u.id];
        if (!b || o.tick > b.until + 5) b = { until: o.tick + 16, steer: (u.id + (o.tick >> 4)) & 1 ? FP : -FP };
        backoff[u.id] = b;
      }
      const b = backoff[u.id];
      if (b && o.tick < b.until) {
        order.throttle = -Math.round(FP * 0.6);
        order.steer = b.steer;
        moved = true;
      }

      // ---- weapons ----
      let firing = false;
      if (target) {
        if (spec.gun.mode === "direct") {
          const lp = leadPoint(u, spec, target);
          const a = angTo(u.x, u.y, lp[0], lp[1]);
          order.aimAt = [Math.round(lp[0]), Math.round(lp[1])];
          const tol = spec.gun.aimTolerance || 0;
          const aimed = Math.abs(angDiff(u.turret, a)) <= tol;
          const inRange = bestD <= spec.gun.maxRange && bestD >= (spec.gun.minRange || 0);
          if (inRange && u.reload === 0 && u.ammo !== 0 && aimed && !friendlyInLine(u, target.x, target.y, o.units)) {
            order.fire = true;
            firing = true;
          }
          // Stop to shoot (removes hull-motion dispersion), except while dodging.
          if (inRange && u.reload === 0 && u.ammo !== 0 && !dodge) {
            order.throttle = 0;
            order.steer = 0;
            moved = false;
          }
        } else if (spec.gun.mode === "indirect" && u.reload === 0 && u.ammo !== 0 && bestD >= spec.gun.minRange && bestD <= spec.gun.maxRange) {
          // artillery: fire at the contact with a simple lead; never into friendly positions
          const lp = leadPoint(u, spec, target);
          if (!friendlyInLine(u, lp[0], lp[1], o.units)) order.fire = [Math.round(lp[0]), Math.round(lp[1])];
        } else if (spec.gun.mode === "lock" && u.ammo !== 0) {
          order.target = target.id;
          if (u.lockTicks >= (spec.gun.lockTicks || 40) && u.reload === 0) order.fire = true;
        }
      }

      // engineer support: smoke when badly outranged, mines on the objective
      if (u.kind === "engineer" && spec.abilities) {
        if (target && bestD < FP * 16 && u.charges && u.charges.smoke > 0 && o.tick - lastSmoke > 200) {
          order.ability = "smoke"; lastSmoke = o.tick;
        } else if (u.charges && u.charges.mine > 0 && o.tick - (lastMine[u.id] || -999) > 30) {
          if (gi >= 0 && fields[gi][tile] === 0) { order.ability = "mine"; lastMine[u.id] = o.tick; }
        }
      }

      // ---- per-kind extras ----
      if (u.kind === "scout" && target && bestD < spec.gun.maxRange) {
        // the scout's gun is hull-mounted: stop so the aim converges
        if (u.reload === 0 && !dodge) { order.throttle = 0; order.steer = 0; }
      }
      if (u.kind === "artillery") {
        // keep away from a close contact while still firing
        if (target && bestD < spec.gun.minRange + FP * 4) {
          const want = angTo(target.x, target.y, u.x, u.y);
          const diff = angDiff(u.heading, want);
          order.steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          order.throttle = FP;
        }
      }
      if (u.kind === "drone") {
        // spot only; no guns. Keep moving to the chosen objective.
      }

      // Skip movement commands while stopping to shoot or dodging was applied.
      if (firing && !dodge) { /* order.throttle set above */ }

      orders.push(order);
    }
    return { units: orders };
  },
};
