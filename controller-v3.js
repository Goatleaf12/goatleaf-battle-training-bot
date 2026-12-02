// goatleaf v3 — "park, double, and shell" (uploaded 2026-11-23)
// Draft: APC + APC + artillery + scout (12 pts).
// Doctrine, from replay diagnosis + simulator source + top-leaderboard study:
//  - Both APCs park on the home objective: an APC inside a held point scores
//    it at 2x (captureWeight), so the home point pays double forever.
//  - The artillery does NOT sit on the point. It advances to ~50 tiles from
//    the enemy point and shells the parked cluster (60 dmg, splash 3,
//    centroid-aimed). Parked squads melt; most replica games end by
//    elimination. It kites home if a gun platform closes in, and drives
//    back to spawn to resupply when dry (the APCs keep the double alone).
//  - The scout takes any free objective (the centre hill is a free
//    1 pt/tick stream), stands off a held enemy point contest-ready, and
//    on two-point maps defends home instead. Nobody assaults, nobody
//    chases: v2's assault rule was the single biggest point leak.
//  - Parked hulls face the enemy spawn (front armour is 2-5x side/rear).
// parker.js — generic "park & hold" controller used as (a) top-style replica
// opponents and (b) the skeleton for goatleaf v3 experiments.
// Config via globalThis.__PARKER_CFG = { draft: [...], sitter: 'scout'|'drone'|null,
// roam: false } set by the bench loader before evaluation.
// Policy: every ground combat unit drives to the home objective (highest
// weight, tie -> nearest spawn) and parks INSIDE its radius. An APC parks at
// the centre (capture double). A designated sitter (scout/drone) takes the
// far objective while it is safe. Nobody assaults, nobody chases: guns fire
// at the weakest self-visible contact in range, with lead.

const FP = 65536;
const FULL = 4096;
const CFG = { draft: ["apc", "apc", "artillery", "scout"], sitter: "scout", focusApc: true, faceOut: true, artyResupply: true, artyAdvance: true, artyKite: true, artyRange: 50, sitterHomeNoHill: true };

let rules = null, map = null, side = 0, objectives0 = [];
let fields = [];
let homeOi = 0, farOi = -1;
let reverseUntil = {}, prog = {};
let spawnFi = -1, artyMode = {};

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return rules.terrainSpeed[map.terrain[ty * map.width + tx]] > 0;
}
let costByClass = [];
function buildField(ox, oy) {
  const W = map.width, H = map.height, N = W * H;
  const f = new Int32Array(N).fill(1e9);
  const settled = new Uint8Array(N);
  const [sx, sy] = tileOf(ox, oy);
  if (!passable(sx, sy)) return f;
  const hCost = new Int32Array(N + 1), hIdx = new Int32Array(N + 1);
  let hn = 0;
  const push = (c, i) => { let n = ++hn; hCost[n] = c; hIdx[n] = i; while (n > 1) { const p = n >> 1; if (hCost[p] <= hCost[n]) break; const tc = hCost[p], ti = hIdx[p]; hCost[p] = hCost[n]; hIdx[p] = hIdx[n]; hCost[n] = tc; hIdx[n] = ti; n = p; } };
  const pop = () => { const topC = hCost[1], topI = hIdx[1]; const lc = hCost[hn], li = hIdx[hn]; hn--; if (hn > 0) { hCost[1] = lc; hIdx[1] = li; let n = 1; for (;;) { let l = 2 * n, r = l + 1, m = n; if (l <= hn && hCost[l] < hCost[m]) m = l; if (r <= hn && hCost[r] < hCost[m]) m = r; if (m === n) break; const tc = hCost[m], ti = hIdx[m]; hCost[m] = hCost[n]; hIdx[m] = hIdx[n]; hCost[n] = tc; hIdx[n] = ti; n = m; } } return [topC, topI]; };
  const start = sy * W + sx;
  f[start] = 0; push(0, start);
  while (hn > 0) {
    const [c, i] = pop();
    if (settled[i] || c > f[i]) continue;
    settled[i] = 1;
    const x = i % W, y = (i / W) | 0;
    for (let d = 0; d < 8; d++) {
      const dx = [1, -1, 0, 0, 1, 1, -1, -1][d], dy = [0, 0, 1, -1, 1, -1, 1, -1][d];
      const nx = x + dx, ny = y + dy;
      if (!passable(nx, ny)) continue;
      if (dx !== 0 && dy !== 0 && !passable(x + dx, y) && !passable(x, y + dy)) continue;
      const ni = ny * W + nx;
      if (settled[ni]) continue;
      const step = costByClass[map.terrain[ny * W + nx]] * ((dx !== 0 && dy !== 0) ? 1.41421 : 1);
      const nc = c + step;
      if (nc < f[ni]) { f[ni] = nc; push(nc, ni); }
    }
  }
  return f;
}
function steerTo(u, spec, want, throttleFrac) {
  const d = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  let th = Math.round(FP * throttleFrac);
  if (Math.abs(d) > 512) th = Math.round(th * 0.25);
  return { steer, throttle: th };
}
function fieldMove(u, spec, fi, tickNow, friends) {
  if (reverseUntil[u.id] && tickNow < reverseUntil[u.id]) return { throttle: -FP, steer: FP };
  if (u.blocked) { reverseUntil[u.id] = tickNow + 8; return { throttle: -FP, steer: FP }; }
  const f = fields[fi];
  let bestA = null, bestScore = Infinity;
  for (let k = 0; k < 16; k++) {
    const a = Math.round(k * FULL / 16);
    const rad = (a / FULL) * 2 * Math.PI;
    const px = u.x + Math.cos(rad) * FP * 2, py = u.y + Math.sin(rad) * FP * 2;
    const [tx, ty] = tileOf(px, py);
    if (!passable(tx, ty)) continue;
    const v = f[ty * map.width + tx];
    if (v >= 1e9) continue;
    let score = v + Math.abs(angDiff(u.heading, a)) / FULL * 6;
    for (const fr of friends) if (dist(px, py, fr.x, fr.y) < FP * 1.8) { score += 30; break; }
    if (score < bestScore) { bestScore = score; bestA = a; }
  }
  if (bestA === null) return { throttle: 0, steer: 0 };
  return steerTo(u, spec, bestA, 1);
}
function pointMove(u, spec, gx, gy) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 341, -341, 683, -683, 1024, -1024];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const [tx, ty] = tileOf(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5);
    if (passable(tx, ty)) { want = a; break; }
  }
  return steerTo(u, spec, want, 1);
}
function pickHome(objs) {
  let best = 0, bestKey = -Infinity;
  const sp = map.spawns[side];
  for (let i = 0; i < objs.length; i++) {
    const d = dist(sp[0] * FP, sp[1] * FP, objs[i].x, objs[i].y) / FP;
    const key = objs[i].weight * 1000 - d;
    if (key > bestKey) { bestKey = key; best = i; }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = CFG.draft;
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    costByClass = [];
    for (let t = 0; t <= 8; t++) { const sp = rules.terrainSpeed[t]; costByClass[t] = sp > 0 ? Math.round(48 * FP / sp) : 0; }
    homeOi = objectives0.length ? pickHome(objectives0) : 0;
    farOi = -1;
    let farD = -1;
    for (let i = 0; i < objectives0.length; i++) {
      if (i === homeOi) continue;
      const o = objectives0[i];
      const espawn = map.spawns[1 - side];
      const d = dist(espawn[0] * FP, espawn[1] * FP, o.x, o.y) / FP; // far point = near ENEMY spawn among the rest
      const key = o.weight * 1000 - d;
      if (key > farD) { farD = key; farOi = i; }
    }
    fields = objectives0.map(o => buildField(o.x, o.y));
    const spw = map.spawns[side];
    spawnFi = fields.length;
    fields.push(buildField((spw[0] + 0.5) * FP, (spw[1] + 0.5) * FP));
    reverseUntil = {}; prog = {}; artyMode = {};
  },
  tick(o) {
    const orders = [];
    const objs = o.objectives && o.objectives.length ? o.objectives : objectives0;
    if (!objs.length) return { units: [] };
    const tickNow = o.tick;
    const mine = o.units.filter(u => u.alive);
    if (!o.canMove) return { units: mine.map(u => ({ id: u.id })) };
    const home = objs[homeOi], far = farOi >= 0 ? objs[farOi] : null;

    // focus: priority 1 = an enemy APC sitting inside any objective (the
    // capture doubler — killing it halves their income). Priority 2 =
    // weakest visible enemy (skip drones unless nothing else).
    let cx = 0, cy = 0; for (const u of mine) { cx += u.x; cy += u.y; }
    if (mine.length) { cx /= mine.length; cy /= mine.length; }
    let focus = null, focusScore = Infinity;
    if (CFG.focusApc) {
      for (const c of o.contacts) {
        if (c.kind !== "apc") continue;
        const onPoint = objs.some(ob => dist(c.x, c.y, ob.x, ob.y) <= ob.radius);
        if (!onPoint) continue;
        const s = c.hpFrac / FP;
        if (s < focusScore) { focusScore = s; focus = c; }
      }
    }
    if (!focus) {
      focusScore = Infinity;
      for (const c of o.contacts) {
        const d = dist(cx, cy, c.x, c.y) / FP;
        const s = c.hpFrac / FP + (c.kind === "drone" ? 0.6 : 0) + d / 400;
        if (s < focusScore) { focusScore = s; focus = c; }
      }
    }
    // enemies inside far point?
    let farFoes = 0, farFoeGuns = 0;
    if (far) for (const c of o.contacts) {
      if (dist(c.x, c.y, far.x, far.y) <= far.radius) { farFoes++; if (c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery") farFoeGuns++; }
    }

    let holderIdx = 0;
    for (const u of mine) {
      const spec = rules.units[u.kind];
      const ord = { id: u.id };
      const isSitterKind = CFG.sitter && u.kind === CFG.sitter;
      // only the FIRST sitter-kind unit sits; others hold
      const sitters = mine.filter(w => CFG.sitter && w.kind === CFG.sitter);
      const amSitter = isSitterKind && sitters[0] && sitters[0].id === u.id && far;
      let goal = null, goalField = -1, parkR = 0;

      if (amSitter) {
        // Sitter target selection uses the DEBOUNCED objective state,
        // which is global knowledge (no vision needed): take any free
        // point (the hill is the classic free stream); if none is free,
        // stand off the enemy-held far point, contest-ready; never walk
        // blind onto a held point (height LOS hides parked guns).
        let tOi = -1, tMode = "hold";
        let bestW = -1;
        for (let i = 0; i < objs.length; i++) {
          if (i === homeOi) continue;
          const ob = objs[i];
          if (ob.owner === side) { tOi = i; tMode = "hold"; break; }
          if (ob.state === "empty" && ob.weight > bestW) { bestW = ob.weight; tOi = i; tMode = "hold"; }
        }
        if (tOi < 0) {
          if (far && far.owner === (1 - side)) { tOi = farOi; tMode = "standoff"; }
          else { tOi = homeOi; tMode = "hold"; }
        }
        // on two-point maps there is no free stream to take: the sitter's
        // gun and body are worth more defending home than standing off
        if (CFG.sitterHomeNoHill && objs.length === 2 && tMode === "standoff") { tOi = homeOi; tMode = "hold"; }
        const tob = objs[tOi];
        goalField = tOi;
        if (tMode === "standoff") {
          // wait at radius+10 on the home side of the enemy point
          const dx = home.x - tob.x, dy = home.y - tob.y;
          const dl = Math.hypot(dx, dy) || 1;
          const sx = tob.x + (dx / dl) * (tob.radius + FP * 10);
          const sy = tob.y + (dy / dl) * (tob.radius + FP * 10);
          goal = { x: Math.round(sx), y: Math.round(sy), radius: FP * 2, weight: 0 };
        } else {
          goal = tob;
        }
      } else {
        goal = home; goalField = homeOi;
      }
      // ROAM (kill-the-doubler): the first MBT leaves home to engage an
      // enemy APC that is doubling on the far point — but only while home
      // is ours and an APC of ours stays inside it. Returns when home is
      // threatened/lost, the doubler is gone, or its HP is low.
      let roaming = false;
      if (CFG.roam === "mbt" && u.kind === "mbt" && far) {
        const firstMbt = mine.find(w => w.kind === "mbt");
        const homeOwned = home.owner === side;
        const ourApcHome = mine.some(w => w.kind === "apc" && w.alive && dist(w.x, w.y, home.x, home.y) <= home.radius);
        const foeApcFar = far.owner === (1 - side) && far.state === "held";
        const homeThreat = o.contacts.some(c => dist(c.x, c.y, home.x, home.y) <= home.radius + FP * 10);
        if (firstMbt && firstMbt.id === u.id && homeOwned && ourApcHome && foeApcFar && !homeThreat && (u.hp / u.maxHp) > 0.35) {
          roaming = true;
        }
      }
      if (roaming) {
        // stand off at gun range on the home side of the far point
        const dFar = dist(u.x, u.y, far.x, far.y);
        const standR = far.radius + FP * 12;
        let mv2 = null;
        if (dFar > standR) {
          const friends = mine.filter(w => w.id !== u.id);
          mv2 = fieldMove(u, spec, farOi, tickNow, friends);
        }
        // fire handled below by the normal gun block (focus = their APC)
        const ord2 = { id: u.id };
        if (mv2) { ord2.steer = mv2.steer; ord2.throttle = mv2.throttle; }
        else ord2.throttle = 0;
        if (spec.gun && focus) {
          const sees = focus.seenBy && focus.seenBy.includes(u.id);
          const fd = dist(u.x, u.y, focus.x, focus.y);
          if (sees && u.reload === 0 && fd <= spec.gun.maxRange && fd >= (spec.gun.minRange || 0)) {
            const flight = fd / spec.gun.shellSpeed;
            const rad = (focus.heading / FULL) * 2 * Math.PI;
            const ax = Math.round(focus.x + Math.cos(rad) * focus.speed * flight);
            const ay = Math.round(focus.y + Math.sin(rad) * focus.speed * flight);
            ord2.aimAt = [ax, ay];
            if (Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= Math.max(spec.gun.aimTolerance * 2, 16)) ord2.fire = [ax, ay];
          } else if (fd <= spec.gun.maxRange * 1.4) ord2.aimAt = [focus.x, focus.y];
        }
        orders.push(ord2);
        continue;
      }
      const myHolder = amSitter ? 0 : holderIdx++;
      // ARTILLERY RESUPPLY CYCLE: with 0 rounds left the gun is dead
      // weight on the point (our APCs keep the double without it), so it
      // drives home, sits in the resupply radius until nearly full, and
      // returns. States: combat -> toSpawn -> loading -> combat.
      let artyAway = false;
      if (u.kind === "artillery" && CFG.artyResupply) {
        const mode = artyMode[u.id] || "combat";
        const spw = map.spawns[side];
        const scx = (spw[0] + 0.5) * FP, scy = (spw[1] + 0.5) * FP;
        if (mode === "combat" && u.ammo === 0) artyMode[u.id] = "toSpawn";
        else if (mode === "toSpawn" && dist(u.x, u.y, scx, scy) <= (rules.resupply ? rules.resupply.radius : FP * 3)) artyMode[u.id] = "loading";
        else if (mode === "loading" && u.ammo >= 8) artyMode[u.id] = "combat";
        const m2 = artyMode[u.id] || "combat";
        if (m2 === "toSpawn" || m2 === "loading") {
          artyAway = true;
          goal = { x: scx, y: scy, radius: FP * 1.2, weight: 0 };
          goalField = spawnFi;
        }
      }
      // park spot: APC at centre; others ring at r*0.45 spread by index
      const isApc = u.kind === "apc";
      let gx = goal.x, gy = goal.y;
      if (!isApc && !amSitter) {
        const ang = (myHolder * 2.4) + 0.7;
        const rr = goal.radius * 0.45;
        gx += Math.cos(ang) * rr; gy += Math.sin(ang) * rr;
      }
      let dGoal = dist(u.x, u.y, gx, gy);
      let inZone = dist(u.x, u.y, goal.x, goal.y) <= goal.radius;
      // ARTILLERY ADVANCE: the gun's presence is not needed on our point
      // (the APCs hold + double), so on wide maps it parks partway toward
      // the enemy point — just close enough to shell it (<=56 tiles) —
      // instead of sitting uselessly out of range at home.
      let advSpot = null;
      if (u.kind === "artillery" && CFG.artyAdvance && far && !artyAway) {
        // kite: an enemy gun platform closing on the gun -> fall back home
        const threatened = CFG.artyKite && o.contacts.some(c => (c.kind === "mbt" || c.kind === "missile" || c.kind === "artillery") && dist(c.x, c.y, u.x, u.y) <= FP * 16);
        const dHF = dist(home.x, home.y, far.x, far.y);
        const adv = threatened ? 0 : Math.max(0, Math.min(dHF - FP * (CFG.artyRange || 56), FP * 32));
        if (adv > FP * 2) {
          advSpot = {
            x: Math.round(home.x + (far.x - home.x) * adv / dHF),
            y: Math.round(home.y + (far.y - home.y) * adv / dHF),
          };
          gx = advSpot.x; gy = advSpot.y;
          inZone = dist(u.x, u.y, gx, gy) <= FP * 1.5;
          dGoal = dist(u.x, u.y, gx, gy);
        }
      }

      // watchdog
      const st = prog[u.id] || (prog[u.id] = { x: u.x, y: u.y, nextCheck: tickNow + 25, escapeUntil: 0, escapeDir: 0 });
      if (tickNow >= st.nextCheck) {
        if (dist(u.x, u.y, st.x, st.y) < FP * 0.4 && !inZone && tickNow >= st.escapeUntil) {
          st.escapeUntil = tickNow + 20;
          st.escapeDir = (u.heading + (u.id % 2 === 0 ? 1024 : -1024)) & (FULL - 1);
        }
        st.x = u.x; st.y = u.y; st.nextCheck = tickNow + 25;
      }

      let mv = null;
      if (tickNow < st.escapeUntil) {
        if (st.escapeUntil - tickNow > 14) mv = { throttle: -FP, steer: 0 };
        else mv = steerTo(u, spec, st.escapeDir, 1);
      } else if (!inZone || dGoal > FP * 0.8) {
        const friends = mine.filter(w => w.id !== u.id);
        mv = advSpot ? pointMove(u, spec, gx, gy)
          : spec.air ? pointMove(u, spec, gx, gy) : (fields[goalField] ? fieldMove(u, spec, goalField, tickNow, friends) : pointMove(u, spec, gx, gy));
        if (inZone && mv) mv = { steer: mv.steer, throttle: Math.round(mv.throttle * 0.6) };
      }
      if (mv) {
        if (mv.throttle > 0) {
          for (const fr of mine) {
            if (fr.id === u.id) continue;
            const d = dist(u.x, u.y, fr.x, fr.y);
            if (d < FP * 1.5 && Math.abs(angDiff(u.heading, angleTo(u.x, u.y, fr.x, fr.y))) < 512) { mv.throttle = 0; break; }
          }
        }
        ord.steer = mv.steer; ord.throttle = mv.throttle;
      } else ord.throttle = 0;

      // gun (ground direct-fire units)
      if (spec.gun && spec.gun.mode === "direct" && focus) {
        const sees = focus.seenBy && focus.seenBy.includes(u.id);
        const fd = dist(u.x, u.y, focus.x, focus.y);
        if (sees && u.reload === 0 && fd <= spec.gun.maxRange && fd >= (spec.gun.minRange || 0)) {
          const flight = fd / spec.gun.shellSpeed;
          const rad = (focus.heading / FULL) * 2 * Math.PI;
          const ax = Math.round(focus.x + Math.cos(rad) * focus.speed * flight);
          const ay = Math.round(focus.y + Math.sin(rad) * focus.speed * flight);
          ord.aimAt = [ax, ay];
          if (Math.abs(angDiff(u.turret, angleTo(u.x, u.y, ax, ay))) <= Math.max(spec.gun.aimTolerance * 2, 16)) ord.fire = [ax, ay];
        } else if (fd <= spec.gun.maxRange * 1.4) ord.aimAt = [focus.x, focus.y];
      }
      // artillery: lob shells at a parked enemy doubler (or their held
      // point's centre) — flight time is long, so only near-stationary
      // targets are worth a round.
      if (u.kind === "artillery" && spec.gun && spec.gun.mode === "indirect" && u.reload === 0 && u.ammo !== 0 && !artyAway) {
        let tgt = null;
        if (focus && focus.kind === "apc" && focus.speed < FP * 0.05) tgt = focus;
        else {
          let bw = -1;
          for (let i = 0; i < objs.length; i++) {
            if (i === homeOi) continue;
            const ob = objs[i];
            if (ob.owner !== (1 - side) || ob.weight <= bw) continue;
            const td = dist(u.x, u.y, ob.x, ob.y);
            if (td >= spec.gun.minRange && td <= spec.gun.maxRange) { bw = ob.weight; tgt = ob; }
          }
          // aim at the centroid of the holders we can see on that point:
          // splash covers the cluster better than the bare centre
          if (tgt) {
            let n = 0, sx = 0, sy = 0;
            for (const c of o.contacts) if (dist(c.x, c.y, tgt.x, tgt.y) <= tgt.radius) { n++; sx += c.x; sy += c.y; }
            if (n > 0) tgt = { x: Math.round(sx / n), y: Math.round(sy / n) };
          }
        }
        if (tgt) {
          const td = dist(u.x, u.y, tgt.x, tgt.y);
          if (td >= spec.gun.minRange && td <= spec.gun.maxRange) ord.fire = [tgt.x, tgt.y];
        }
      }
      // faceOut: while parked, turn the hull's front armour toward the
      // enemy spawn (front armour is 2-5x side/rear on every hull).
      if (!mv && CFG.faceOut && !spec.air && map) {
        const esp = map.spawns[1 - side];
        const want = angleTo(u.x, u.y, esp[0] * FP, esp[1] * FP);
        const st2 = steerTo(u, spec, want, 0);
        ord.steer = st2.steer; ord.throttle = 0;
      }
      orders.push(ord);
    }
    return { units: orders };
  },
};
