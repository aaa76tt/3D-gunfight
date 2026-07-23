/**
 * 无头运行时测试：在 Node 中验证核心游戏逻辑（无需浏览器/WebGL）
 * 用法：node test-runtime.mjs
 */
globalThis.window = { devicePixelRatio: 1 }; // config.js 顶层会读取

const THREE = await import('./vendor/three.module.js');
const { raySphere, rayAABB, coneDirection, resolveCollisions, lineOfSight, groundHeight, pickMeleeTarget } = await import('./js/utils/math.js');
const { RULES, CLASSES, SIDEARMS, randomClassKey, AI_LEVELS, MAPS, MODES, sensToRad } = await import('./js/config.js');
const { buildMap } = await import('./js/world/maps.js');
const { CaptureManager } = await import('./js/world/capturePoints.js');
const { Grenade } = await import('./js/entities/grenade.js');
const {
  buildDeployOptions, isPosFree, resolvePointSpawn, resolveDeployPos,
  pickBotDeployOption, TeamWipeTracker, pickFFASpawn,
} = await import('./js/world/deployPoints.js');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log(`✔ ${msg}`);
  else { console.error(`❌ ${msg}`); failures++; }
}

// ---------- 数学库 ----------
{
  const o = new THREE.Vector3(0, 0, 0), d = new THREE.Vector3(0, 0, -1);
  assert(Math.abs(raySphere(o, d, new THREE.Vector3(0, 0, -5), 1) - 4) < 1e-6, 'raySphere 正面命中距离正确');
  assert(raySphere(o, d, new THREE.Vector3(5, 0, 5), 1) === Infinity, 'raySphere 偏离未命中');
  const box = new THREE.Box3(new THREE.Vector3(-1, -1, -6), new THREE.Vector3(1, 1, -4));
  assert(Math.abs(rayAABB(o, d, box) - 4) < 1e-6, 'rayAABB 命中距离正确');
  assert(rayAABB(o, new THREE.Vector3(0, 0, 1), box) === Infinity, 'rayAABB 背向未命中');

  // 锥形散布：1000 次采样全部不超过最大角
  let maxAng = 0;
  const axis = new THREE.Vector3(0, 0, -1);
  for (let i = 0; i < 1000; i++) {
    const v = coneDirection(axis, 0.05);
    maxAng = Math.max(maxAng, v.angleTo(axis));
  }
  assert(maxAng <= 0.05 + 1e-4, `锥形散布上限正确（实测最大 ${(maxAng * 1000).toFixed(1)}mrad）`);

  // 碰撞推挤：圆柱嵌入盒子后被推出且不重叠
  const pos = new THREE.Vector3(0.9, 0, 0.5);
  const cbox = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
  resolveCollisions(pos, 0.5, [cbox]);
  const cx = Math.max(-1, Math.min(1, pos.x)), cz = Math.max(-1, Math.min(1, pos.z));
  const dist = Math.hypot(pos.x - cx, pos.z - cz);
  assert(dist >= 0.5 - 1e-6, `resolveCollisions 推挤正确（余量 ${dist.toFixed(3)}）`);

  // 视线遮挡
  const wall = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 3, 1));
  assert(!lineOfSight(new THREE.Vector3(0, 1, 5), new THREE.Vector3(0, 1, -5), [wall]), 'lineOfSight 被墙遮挡');
  assert(lineOfSight(new THREE.Vector3(5, 1, 5), new THREE.Vector3(5, 1, -5), [wall]), 'lineOfSight 绕开墙通畅');
}

// ---------- 跳跃翻越（支撑面物理） ----------
{
  // 模拟玩家以 4.4m/s 前进并起跳（vy=6.4，重力 14）撞向障碍物
  function simulateJump(obstacleHeight, obstacleDepth) {
    const box = new THREE.Box3(
      new THREE.Vector3(-1.5, 0, -obstacleDepth / 2),
      new THREE.Vector3(1.5, obstacleHeight, obstacleDepth / 2)
    );
    const pos = new THREE.Vector3(0, 0, 3.5);
    const vel = new THREE.Vector3(0, 6.4, -4.4);
    const dt = 1 / 60;
    let landedOnTop = false;
    for (let t = 0; t < 2.2; t += dt) {
      vel.y -= 14 * dt;
      pos.addScaledVector(vel, dt);
      resolveCollisions(pos, 0.42, [box]);
      const gy = groundHeight(pos, 0.42, [box]);
      if (vel.y <= 0 && pos.y <= gy + 1e-3) {
        pos.y = gy; vel.y = 0;
        if (Math.abs(gy - obstacleHeight) < 1e-6) landedOnTop = true;
      }
      if (pos.z < -3) break;
    }
    return { pos, landedOnTop };
  }

  const low = simulateJump(1.0, 0.6);
  assert(low.pos.z < -0.5, `跳过 1.0m 矮墙（落点 z=${low.pos.z.toFixed(2)}）`);

  const crate = simulateJump(1.4, 2.0);
  assert(crate.landedOnTop || crate.pos.z < -1.5, `跃上 1.4m 箱顶（顶面站立=${crate.landedOnTop}）`);

  const tall = simulateJump(3.0, 0.6);
  assert(tall.pos.z > 0.6 && tall.pos.y <= 0.01, `3.0m 高墙仍然阻挡（停在 z=${tall.pos.z.toFixed(2)}）`);

  // 支撑面：站在箱顶后走出边缘应下落
  {
    const box = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 1.4, 1));
    const onTop = new THREE.Vector3(0, 1.4, 0);
    assert(Math.abs(groundHeight(onTop, 0.42, [box]) - 1.4) < 1e-6, '箱顶支撑面高度正确');
    const offEdge = new THREE.Vector3(3, 1.4, 3);
    assert(groundHeight(offEdge, 0.42, [box]) === 0, '走出箱顶后支撑面回到地面');
  }
}

// ---------- 六张地图合法性 ----------
const fakeScene = { add() {}, remove() {}, background: null, fog: null };
const MAP_KEYS = ['dock', 'highway', 'city', 'ruins', 'village', 'fortress', 'barracks'];
for (const key of MAP_KEYS) {
  const map = buildMap(key, fakeScene);
  assert(map.colliders.length > 40, `${key}: 碰撞体数量 ${map.colliders.length} > 40（障碍物加密生效）`);
  assert(map.points.length === 9, `${key}: 9 个据点`);
  assert(map.spawnsA.length === 20 && map.spawnsB.length === 20, `${key}: 双方各 20 个出生点`);

  // 据点初始归属：1 我方 + 1 敌方 + 3 中立（经 CaptureManager 解析）
  {
    const mgr = new CaptureManager(map.points, fakeScene, null);
    const nA = mgr.points.filter((p) => p.owner === 'A').length;
    const nB = mgr.points.filter((p) => p.owner === 'B').length;
    const nN = mgr.points.filter((p) => p.owner === null).length;
    assert(nA === 1 && nB === 1 && nN === 7, `${key}: 据点归属 1 我方/1 敌方/7 中立（${nA}/${nB}/${nN}）`);
  }

  // 出生点不得卡在障碍里
  let stuck = 0;
  for (const sp of [...map.spawnsA, ...map.spawnsB]) {
    const before = sp.clone();
    resolveCollisions(sp, 0.42, map.colliders);
    if (before.distanceTo(sp) > 0.01) stuck++;
  }
  assert(stuck === 0, `${key}: 出生点无卡墙（${stuck} 个冲突）`);

  // 据点中心不得被障碍封死（半径内至少可以站人）
  let blocked = 0;
  for (const p of map.points) {
    const test = p.pos.clone();
    resolveCollisions(test, 0.42, map.colliders);
    if (test.distanceTo(p.pos) > 0.01) blocked++;
  }
  assert(blocked === 0, `${key}: 据点中心可站立（${blocked} 个被堵）`);

  // 双方出生点到 B 点应有大致可行走的开阔通道（抽查中点不被封死）
  const mid = map.points[1].pos;
  assert(Number.isFinite(mid.x) && Math.abs(mid.x) <= RULES.mapBounds && Math.abs(mid.z) <= RULES.mapBounds, `${key}: B 点在界内`);

  // 地图跨度（整体缩放后应明显大于原始 124m）
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const box of map.colliders) {
    minX = Math.min(minX, box.min.x); maxX = Math.max(maxX, box.max.x);
    minZ = Math.min(minZ, box.min.z); maxZ = Math.max(maxZ, box.max.z);
  }
  const span = Math.max(maxX - minX, maxZ - minZ);
  assert(span > 150, `${key}: 地图跨度 ${span.toFixed(0)}m > 150m（放大生效）`);

  // 出生点与据点均在边界内
  for (const sp of [...map.spawnsA, ...map.spawnsB, ...map.points.map((p) => p.pos)]) {
    assert(Math.abs(sp.x) <= RULES.mapBounds + 3 && Math.abs(sp.z) <= RULES.mapBounds + 3, `${key}: 出生点/据点在界内`);
  }

  // 楼房碰撞精确性：门洞可通过、墙体阻挡、楼内可站、门楣在头顶
  for (const bd of map.builder.buildings || []) {
    const inside = isPosFree(bd.cx, bd.cz, 0.4, map.colliders);
    assert(inside, `${key}: 楼房(${bd.cx.toFixed(0)},${bd.cz.toFixed(0)}) 内部可站立`);
    // 每扇门：门口中心应可通行
    for (const [face, off] of bd.doors) {
      const dx = face === 'W' ? -bd.w / 2 : face === 'E' ? bd.w / 2 : off;
      const dz = face === 'N' ? -bd.d / 2 : face === 'S' ? bd.d / 2 : off;
      const px = bd.cx + (face === 'W' || face === 'E' ? dx : off);
      const pz = bd.cz + (face === 'N' || face === 'S' ? dz : off);
      assert(isPosFree(px, pz, 0.38, map.colliders),
        `${key}: 楼房(${bd.cx.toFixed(0)},${bd.cz.toFixed(0)}) ${face} 门可通行`);
    }
    // 无门墙面中点应被阻挡（取 N 面无门时验证；有门则取该面偏移端点）
    const walls = [
      ['N', bd.cx, bd.cz - bd.d / 2], ['S', bd.cx, bd.cz + bd.d / 2],
      ['W', bd.cx - bd.w / 2, bd.cz], ['E', bd.cx + bd.w / 2, bd.cz],
    ];
    let blockedWall = 0;
    for (const [face, wx, wz] of walls) {
      const hasDoor = bd.doors.some(([df]) => df === face);
      if (hasDoor) continue;
      if (!isPosFree(wx, wz, 0.3, map.colliders)) blockedWall++;
    }
    const solidFaces = 4 - new Set(bd.doors.map(([f]) => f)).size;
    assert(blockedWall >= solidFaces, `${key}: 楼房(${bd.cx.toFixed(0)},${bd.cz.toFixed(0)}) 无门墙全部封闭（${blockedWall}/${solidFaces}）`);
  }
}

// ---------- 二楼据点：登楼路径可走通（模拟 AI 沿 route 步行） ----------
{
  for (const key of MAP_KEYS) {
    const map = buildMap(key, fakeScene);
    const mgr = new CaptureManager(map.points, fakeScene, null);
    for (const p of mgr.points) {
      if (!p.route) {
        assert(!(p.pos.y > 1), `${key}: ${p.id} 点位于高处但缺少登楼路径`);
        continue;
      }
      // 从楼外路径起点模拟步行：沿路径点推进，groundHeight 步进爬升 + resolveCollisions 防穿墙
      const pos = p.route[0].clone();
      pos.y = 0;
      let ok = true;
      for (const wp of [...p.route.slice(1), p.pos]) {
        let reached = false;
        for (let i = 0; i < 1500; i++) { // 迭代预算按 3.4 倍地图尺度放大（单段最长约 90m）
          const dx = wp.x - pos.x, dz = wp.z - pos.z;
          const d = Math.hypot(dx, dz);
          if (d < 0.5) { reached = true; break; }
          pos.x += (dx / d) * 0.12;
          pos.z += (dz / d) * 0.12;
          pos.y = groundHeight(pos, 0.42, map.colliders);
          resolveCollisions(pos, 0.42, map.colliders);
        }
        if (!reached) { ok = false; break; }
      }
      assert(ok && Math.abs(pos.y - p.pos.y) < 0.5,
        `${key}: ${p.id} 二楼点沿路径可达（终点高度 ${pos.y.toFixed(2)} / 期望 ${p.pos.y.toFixed(2)}）`);
    }
  }
}

// ---------- 二楼楼板洞：楼梯槽北端缺口已封堵（AI 掉落陷阱回归） ----------
{
  for (const key of MAP_KEYS) {
    const map = buildMap(key, fakeScene);
    for (const bd of map.builder.buildings || []) {
      if (!bd.twoFloor || !bd.slotProbe) continue;
      const gy = groundHeight(bd.slotProbe, 0.42, map.colliders);
      assert(Math.abs(gy - bd.floorY) < 0.1,
        `${key}: 楼房(${bd.cx.toFixed(0)},${bd.cz.toFixed(0)}) 楼梯槽楼板洞已封堵（支撑面 ${gy.toFixed(2)} ≈ 楼板 ${bd.floorY.toFixed(2)}）`);
    }
  }
}

// ---------- 据点占领逻辑 ----------
{
  const defs = [
    { id: 'A', pos: new THREE.Vector3(-20, 0, 20) },
    { id: 'B', pos: new THREE.Vector3(0, 0, 0) },
    { id: 'C', pos: new THREE.Vector3(20, 0, -20) },
  ];
  const mgr = new CaptureManager(defs, fakeScene, null);
  const [pA, pB, pC] = mgr.points;
  assert(pA.owner === 'A' && pC.owner === 'B' && pB.owner === null, '初始归属：A 我方 / C 敌方 / B 中立');

  // B 队 1 人占领 B 点（站在圈内的假人士兵）
  const enemy = { team: 'B', pos: new THREE.Vector3(0, 0, 0), alive: true };
  const playerIdle = { team: 'A', pos: new THREE.Vector3(999, 0, 999), alive: true };
  let captured = null;
  for (let t = 0; t < RULES.captureTime * 2.5; t += 0.1) {
    mgr.update(0.1, [playerIdle, enemy], (p) => { captured = p; });
  }
  assert(pB.owner === 'B' && captured === pB, '单方驻留后 B 点被占领');
  assert(mgr.countOwned('B') === 2, '占领后 B 队持有 2 点');

  // 双方同圈 → 争夺，归属不变
  const ally = { team: 'A', pos: new THREE.Vector3(1, 0, 1), alive: true };
  const before = pB.owner;
  for (let t = 0; t < 2; t += 0.1) mgr.update(0.1, [ally, enemy], () => {});
  assert(pB.contested && pB.owner === before, '双方同圈进入争夺且归属不变');

  // 夺取敌方点：过半先中立化（回调 owner=null，不能谎报为某方占领），100% 才易主
  enemy.pos.set(999, 0, 999); // 敌方离场
  const events = [];
  let sawNeutral = false;
  for (let t = 0; t < RULES.captureTime * 3; t += 0.1) {
    mgr.update(0.1, [ally, enemy], (p) => events.push(p.owner));
    if (pB.owner === null) sawNeutral = true;
    if (pB.owner === 'A') break;
  }
  assert(sawNeutral && pB.owner === 'A', '夺取敌方点：先抽空变中立，读条满后归我方');
  assert(events.length >= 2 && events[0] === null && events[events.length - 1] === 'A',
    `易主回调顺序：先中立后占领（实际 ${events.join('→')}）`);
  assert(!events.includes('B') || events.indexOf('B') === 0, '夺取过程中不回调敌方占领');
}

// ---------- AI 随机兵种 ----------
{
  const seen = new Set();
  let invalid = 0;
  for (let i = 0; i < 60; i++) {
    const k = randomClassKey();
    if (!CLASSES[k]) invalid++;
    seen.add(k);
  }
  assert(invalid === 0, '随机兵种键全部合法');
  assert(seen.size === 3, `随机兵种覆盖全部三类（实测覆盖 ${seen.size} 类）`);
  // 兵种参数完整性（AI 依赖这些字段）
  for (const [k, c] of Object.entries(CLASSES)) {
    assert(
      Number.isFinite(c.damage) && Number.isFinite(c.rpm) && Number.isFinite(c.moveMul) && Number.isFinite(c.headMul),
      `兵种 ${k} 参数完整（damage/rpm/moveMul/headMul）`
    );
  }
}

// ---------- 武器型号（WEAPONS 表 + weaponSpec 解析） ----------
{
  const { WEAPONS, weaponSpec } = await import('./js/config.js');
  // 每兵种恰好 3 款、恰有 1 款默认，默认款参数与 CLASSES 一致（AI 用默认型）
  for (const [ck, group] of Object.entries(WEAPONS)) {
    const keys = Object.keys(group);
    assert(keys.length === 3, `兵种 ${ck} 有 3 款武器型号（实测 ${keys.length}）`);
    const defs = keys.filter((k) => group[k].default);
    assert(defs.length === 1, `兵种 ${ck} 恰好 1 款默认武器`);
    const base = CLASSES[ck], dw = group[defs[0]];
    assert(dw.damage === base.damage && dw.rpm === base.rpm && dw.mag === base.mag,
      `兵种 ${ck} 默认武器参数与 CLASSES 一致（AI 武器不变）`);
    for (const k of keys) {
      const w = group[k];
      assert(Number.isFinite(w.damage) && Number.isFinite(w.rpm) && Number.isFinite(w.mag)
        && Number.isFinite(w.spreadAds) && w.weaponName && w.desc,
        `武器 ${ck}/${k} 参数与简介完整`);
    }
  }
  assert(weaponSpec('rifle', 'mk4').damage === 34, 'weaponSpec 正确解析步枪 MK-4');
  assert(weaponSpec('sniper', 'amr50').weaponName.includes('AMR-50'), 'weaponSpec 正确解析 AMR-50');
  assert(weaponSpec('sniper', 'dsr1').boltAction === false, 'DSR-1 为半自动（非栓动）');
  assert(weaponSpec('smg', '不存在') === Object.values(WEAPONS.smg).find((w) => w.default),
    '非法型号回落到兵种默认武器');
  assert(weaponSpec('smg', null).weaponName === 'VX-9 冲锋枪', '空型号回落到默认武器');
  assert(weaponSpec('ghost', 'x') === CLASSES.ghost, '非法兵种回落到 CLASSES 查找（undefined 不崩）');
}

// ---------- AI 难度档位（锁定：伤害/血量三档一致，梯度只在技术维度） ----------
{
  const L = AI_LEVELS;
  assert(L.rookie.damageMul === 1 && L.normal.damageMul === 1 && L.veteran.damageMul === 1, 'AI 三档伤害保持一致（未修改）');
  assert(L.rookie.hp === 100 && L.normal.hp === 100 && L.veteran.hp === 100, 'AI 三档血量保持一致（未修改）');
  assert(L.rookie.reaction > L.normal.reaction && L.normal.reaction > L.veteran.reaction,
    `反应时间梯度 新${L.rookie.reaction}s > 普${L.normal.reaction}s > 老${L.veteran.reaction}s`);
  assert(L.rookie.aimError > L.normal.aimError && L.normal.aimError > L.veteran.aimError,
    `瞄准误差梯度 新${L.rookie.aimError} > 普${L.normal.aimError} > 老${L.veteran.aimError}`);
  assert(L.veteran.aggression > L.normal.aggression && L.normal.aggression > L.rookie.aggression,
    '攻击欲梯度 老手 > 普通 > 新手');
  assert(L.veteran.speedMul > L.rookie.speedMul && L.veteran.strafeMul > L.rookie.strafeMul,
    '移速/走位梯度 老手 > 新手');
  assert(RULES.grenadeRadius >= 12, `手雷爆炸半径已扩大（${RULES.grenadeRadius}m）`);
  assert(RULES.respawnDelay >= 6, `重生时间已延长（${RULES.respawnDelay}s）`);
  assert(RULES.mapScale > 1 && RULES.mapBounds >= 80, `地图已放大（缩放 ${RULES.mapScale}x，边界 ${RULES.mapBounds}m）`);
  assert(RULES.spawnProtect >= 1, `出生保护时间（${RULES.spawnProtect}s）`);
  assert(RULES.teamSize === 20, `每队 20 人（实际 ${RULES.teamSize}）`);
  assert(RULES.matchTime === 480, `每局 8 分钟（实际 ${RULES.matchTime}s）`);
}

// ---------- 部署点系统（玩家/AI 共用） ----------
{
  // ① 选项列表跟随据点归属
  const mkPoints = (owners) => ['A', 'B', 'C'].map((id, i) => ({ id, owner: owners[i], pos: new THREE.Vector3() }));
  let opts = buildDeployOptions('A', mkPoints(['A', null, 'B'])); // 开局归属
  assert(opts.length === 2 && opts[0].key === 'base' && opts[1].key === 'point-A',
    `部署点：开局我方 = 主基地 + A 点（实际 ${opts.map((o) => o.key).join(',')}）`);
  opts = buildDeployOptions('B', mkPoints(['A', null, 'B']));
  assert(opts.length === 2 && opts[1].key === 'point-C', '部署点：开局敌方 = 主基地 + C 点');
  opts = buildDeployOptions('A', mkPoints(['A', 'A', 'B'])); // 我方夺下 B 点
  assert(opts.length === 3 && opts.some((o) => o.key === 'point-B'), '部署点：夺下 B 点后可选 B 据点');
  opts = buildDeployOptions('A', mkPoints(['B', 'B', 'B'])); // 全面失守
  assert(opts.length === 1 && opts[0].key === 'base', '部署点：据点全丢时只剩主基地保底');

  // ② isPosFree 基本判定
  const wall = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
  const curb = new THREE.Box3(new THREE.Vector3(5, 0, 5), new THREE.Vector3(7, 0.4, 7)); // 可迈上的矮台
  assert(!isPosFree(0, 0, 0.42, [wall]), 'isPosFree：与墙重叠 → 不可站');
  assert(isPosFree(3, 3, 0.42, [wall]), 'isPosFree：远离障碍 → 可站');
  assert(isPosFree(6, 6, 0.42, [curb]), 'isPosFree：矮台阶不阻挡（与碰撞规则一致）');

  // ③ 六张真实地图：每个据点都能解析出安全出生位
  for (const key of MAP_KEYS) {
    const map = buildMap(key, fakeScene);
    const mgr = new CaptureManager(map.points, fakeScene, null);
    for (const p of mgr.points) {
      const sp = resolvePointSpawn(p.pos, map.colliders);
      const d = Math.hypot(sp.x - p.pos.x, sp.z - p.pos.z);
      assert(d <= RULES.pointRadius + 0.01 && isPosFree(sp.x, sp.z, 0.42, map.colliders, sp.y || 0)
        && Math.abs(sp.x) <= RULES.mapBounds && Math.abs(sp.z) <= RULES.mapBounds
        && Math.abs((sp.y || 0) - (p.pos.y || 0)) <= 1.0,
        `${key}: ${p.id} 点部署位安全（距中心 ${d.toFixed(1)}m，高差 ${Math.abs((sp.y || 0) - (p.pos.y || 0)).toFixed(1)}m）`);
    }
    // resolveDeployPos：base → 来自主基地出生点数组
    const pos = resolveDeployPos({ key: 'base', kind: 'base', pointId: null }, map.spawnsA, mgr.points, map.colliders);
    assert(map.spawnsA.some((s) => s.equals(pos)), `${key}: 主基地部署位来自出生点表`);
  }

  // ④ AI 选择：只剩主基地时必选 base；有据点时会高比例压上前线
  const onlyBase = pickBotDeployOption('A', mkPoints(['B', 'B', 'B']));
  assert(onlyBase.key === 'base', 'AI 部署：据点全丢时只能回主基地');
  let frontline = 0;
  const ownPts = mkPoints(['A', 'A', 'B']);
  for (let i = 0; i < 300; i++) {
    if (pickBotDeployOption('A', ownPts).kind === 'point') frontline++;
  }
  assert(frontline / 300 > 0.5, `AI 部署：倾向部署前线据点（${(frontline / 3).toFixed(0)}% 选了据点）`);

  // ⑤ 灭队检测：只报一次、复活重置、两队独立
  const wt = new TeamWipeTracker();
  assert(wt.check('A', 0) === 'A', '灭队：A 队全灭触发播报');
  assert(wt.check('A', 0) === null, '灭队：持续全灭不重复播报');
  assert(wt.check('A', 2) === null, '灭队：A 队复活后无播报（状态重置）');
  assert(wt.check('A', 0) === 'A', '灭队：再次全灭再次播报');
  assert(wt.check('B', 0) === 'B', '灭队：B 队状态独立检测');
  assert(wt.check('A', 0) === null, '灭队：A 队全灭期间不受 B 队影响');
}

// ---------- 大混战（FFA）模式 ----------
{
  // ① 配置完整性
  assert(MODES && MODES.ffa && MODES.conquest, '游戏模式配置存在（conquest/ffa）');
  assert(Object.keys(MAPS).length === 7, `地图共 ${Object.keys(MAPS).length} 张（码头/公路/城市/废墟/村庄/要塞/军营）`);
  assert(RULES.ffaBots >= 5 && RULES.ffaKillTarget > 0 && RULES.ffaKillTarget < RULES.killTarget,
    `FFA 规则合理（${RULES.ffaBots} 个 AI，${RULES.ffaKillTarget} 杀获胜）`);

  // ② pickFFASpawn：远离人群（用固定种子 rng，避免抽样抖动）
  const candidates = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(60, 0, 60)];
  const crowd = [
    { pos: new THREE.Vector3(1, 0, 1), alive: true },
    { pos: new THREE.Vector3(-2, 0, 2), alive: true },
  ];
  let seed = 42;
  const seededRng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 10; i++) {
    const pick = pickFFASpawn(candidates, crowd, seededRng);
    assert(pick === candidates[1], 'FFA 出生点远离人群（选中空旷候选）');
  }
  // 全部阵亡时不影响挑选
  const allDead = crowd.map((s) => ({ ...s, alive: false }));
  assert(pickFFASpawn(candidates, allDead), 'FFA 出生：无存活单位时仍可挑选');

  // ③ FFA 出生候选点覆盖六张地图（主基地+据点安全点，均在界内且不卡墙）
  for (const key of MAP_KEYS) {
    const map = buildMap(key, fakeScene);
    const cands = [...map.spawnsA, ...map.spawnsB];
    for (const p of map.points) cands.push(resolvePointSpawn(p.pos, map.colliders));
    assert(cands.length === 49, `${key}: FFA 出生候选 49 个（40 基地+9 据点）`);
    let bad = 0;
    for (const c of cands) {
      if (!isPosFree(c.x, c.z, 0.42, map.colliders, c.y || 0)) bad++;
      if (Math.abs(c.x) > RULES.mapBounds || Math.abs(c.z) > RULES.mapBounds) bad++;
    }
    assert(bad === 0, `${key}: FFA 出生候选全部安全（${bad} 个异常）`);
  }

  // ④ 回归：AI 索敌绝不锁定自己（"友军拧成柱子"bug）
  const { Bot } = await import('./js/entities/bot.js');
  const gSelf = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
  };
  const selfBot = new Bot(gSelf, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  selfBot.brain._think({
    getEnemiesOf: () => [selfBot], // 即便上层出错把自己放进敌人列表
    colliders: [],
    captureMgr: null,
  });
  assert(selfBot.brain.target !== selfBot, 'AI 索敌排除自己（不会锁定自己）');
}

// ---------- 出生保护行为（实例化 Player/Bot 走真实 damage 路径） ----------
{
  const { Player } = await import('./js/entities/player.js');
  const { Bot } = await import('./js/entities/bot.js');
  const mkGame = () => ({
    time: 100,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
  });

  const g1 = mkGame();
  const p = new Player(g1, 'rifle');
  p.spawn(new THREE.Vector3(0, 0, 0), 0);
  assert(p.protected, '玩家出生即处于保护中');
  p.damage(50, new THREE.Vector3(), null);
  assert(p.hp === 100, '玩家保护期免疫伤害');
  g1.time += RULES.spawnProtect + 0.1;
  p.damage(50, new THREE.Vector3(), null);
  assert(p.hp === 50, '玩家保护期过后正常掉血');

  const g2 = mkGame();
  const b = new Bot(g2, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  b.damage(50, new THREE.Vector3(), null);
  assert(b.hp === 100, 'AI 保护期免疫伤害');
  g2.time += RULES.spawnProtect + 0.1;
  b.damage(50, new THREE.Vector3(), null);
  assert(b.hp === 50, 'AI 保护期过后正常掉血');

  const g3 = mkGame();
  const b2 = new Bot(g3, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  b2.protectUntil = 0; // 模拟 botFire 中"开火即解除保护"
  b2.damage(50, new THREE.Vector3(), null);
  assert(b2.hp === 50, '开火后保护立即解除');
}

// ---------- AI 跳跃翻越护栏（公路护栏 0.9m） ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const rail = new THREE.Box3(new THREE.Vector3(-12, 0, -6), new THREE.Vector3(12, 0.9, -5.2));
  const g = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [rail],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    getEnemiesOf: () => [], captureMgr: null,
  };
  const bot = new Bot(g, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, -2), 'rifle');
  bot.brain = { update() {}, target: null }; // 摘掉大脑，手动驱动
  bot.moveInput.set(0, 0, -1);               // 径直朝护栏推进
  let crossed = false;
  let lastZ = bot.pos.z;
  for (let t = 0; t < 8; t += 1 / 60) {
    g.time = t;
    // 模拟大脑的卡住检测：贴近栏杆且前进停滞 → 请求跳跃
    if (bot.pos.z < -4.2 && bot.pos.z > lastZ - 0.001) bot.wantJump = true;
    bot.update(1 / 60);
    lastZ = bot.pos.z;
    if (bot.pos.z < -6.4 && bot.pos.y < 0.05) { crossed = true; break; }
  }
  assert(crossed, 'AI 被护栏卡住后跳跃翻越 0.9m 护栏');
}

// ---------- AI 登楼寻路：从一楼楼内出发找到二楼据点 ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const map = buildMap('city', fakeScene);
  const mgr = new CaptureManager(map.points, fakeScene, null);
  const dPoint = mgr.points.find((p) => p.id === 'D');
  assert(dPoint && dPoint.route && dPoint.pos.y > 1, '城市 D 点为二楼点且有登楼路径');
  const g = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: map.colliders,
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    getEnemiesOf: () => [], captureMgr: mgr,
  };
  // 出生在一层楼内正下方（楼梯口被墙挡住、楼梯脚可见的典型死角）
  const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(dPoint.pos.x + 1, 0, dPoint.pos.z), 'rifle');
  bot.protectUntil = 0;
  bot.brain._think = () => { bot.brain.objective = dPoint; }; // 锁定目标为 D 点
  let reached = false;
  for (let t = 0; t < 40; t += 1 / 60) {
    g.time = t;
    bot.update(1 / 60);
    const d2 = Math.hypot(bot.pos.x - dPoint.pos.x, bot.pos.z - dPoint.pos.z);
    if (d2 < RULES.pointRadius * 0.8 && Math.abs(bot.pos.y - dPoint.pos.y) < 0.6) { reached = true; break; }
  }
  assert(reached, `AI 从一楼楼内出发沿路径登上二楼据点（末位置 y=${bot.pos.y.toFixed(2)}）`);
}

// ---------- AI 军营登楼：街道上出发穿过走廊登上西楼三楼 D 点 ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const map = buildMap('barracks', fakeScene);
  const mgr = new CaptureManager(map.points, fakeScene, null);
  const dPoint = mgr.points.find((p) => p.id === 'D');
  assert(dPoint && dPoint.route && dPoint.pos.y > 6, '军营 D 点为三楼点且有登楼路径');
  const g = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: map.colliders,
    buildingsMeta: map.builder.buildings,
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    getEnemies: () => [], getEnemiesOf: () => [], captureMgr: mgr,
  };
  // 出生在西楼南门外的街道上（需进门 → 一跑楼梯 → 二楼走廊 → 二跑楼梯 → 三楼）
  const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(-48, 0, 100), 'rifle');
  bot.protectUntil = 0;
  bot.brain._think = () => { bot.brain.objective = dPoint; }; // 锁定目标为 D 点
  let reached = false;
  for (let t = 0; t < 160; t += 1 / 60) { // 军营路径长（街道→三楼约 110s），预算放宽
    g.time = t;
    bot.update(1 / 60);
    const d2 = Math.hypot(bot.pos.x - dPoint.pos.x, bot.pos.z - dPoint.pos.z);
    if (d2 < RULES.pointRadius * 0.8 && Math.abs(bot.pos.y - dPoint.pos.y) < 0.6) { reached = true; break; }
  }
  assert(reached, `AI 军营街道出发登上三楼 D 点（末位置 y=${bot.pos.y.toFixed(2)}，2D 距 ${Math.hypot(bot.pos.x - dPoint.pos.x, bot.pos.z - dPoint.pos.z).toFixed(1)}m）`);
}

// ---------- AI 贴墙绕行：要塞北侧出发绕过碉堡登上 D 点（用户反馈卡点） ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const map = buildMap('fortress', fakeScene);
  const mgr = new CaptureManager(map.points, fakeScene, null);
  const dPoint = mgr.points.find((p) => p.id === 'D');
  const g = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: map.colliders,
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    getEnemiesOf: () => [], captureMgr: mgr,
  };
  // 碉堡门朝南开，AI 从北侧接近：直线被北墙挡住，必须单侧绕行至南侧入口再上楼
  const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(dPoint.pos.x, 0, dPoint.pos.z - 20), 'rifle');
  bot.protectUntil = 0;
  bot.brain._think = () => { bot.brain.objective = dPoint; };
  let reached2 = false;
  for (let t = 0; t < 60; t += 1 / 60) {
    g.time = t;
    bot.update(1 / 60);
    const d2 = Math.hypot(bot.pos.x - dPoint.pos.x, bot.pos.z - dPoint.pos.z);
    if (d2 < RULES.pointRadius * 0.8 && Math.abs(bot.pos.y - dPoint.pos.y) < 0.6) { reached2 = true; break; }
  }
  assert(reached2, `AI 从北侧绕行碉堡登上要塞 D 点（末位置 y=${bot.pos.y.toFixed(2)}，2D 距 ${Math.hypot(bot.pos.x - dPoint.pos.x, bot.pos.z - dPoint.pos.z).toFixed(1)}m）`);
}

// ---------- AI 院门寻路：要塞全队 5 个 AI 真实大脑自主夺点（用户反馈卡点回归） ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const { rotateMap180 } = await import('./js/world/mapTransform.js');
  for (const rotated of [false, true]) {
    const map = buildMap('fortress', fakeScene);
    if (rotated) rotateMap180(map);
    const mgr = new CaptureManager(map.points, fakeScene, null);
    const g = {
      time: 0,
      engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
      colliders: map.colliders,
      buildingsMeta: map.builder.buildings,
      hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
      effects: { addShake() {} },
      onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
      getEnemiesOf: () => [], captureMgr: mgr,
    };
    const bots = map.spawnsA.slice(0, 5).map((sp) => {
      const b = new Bot(g, 'A', AI_LEVELS.normal, sp.clone(), 'rifle');
      b.protectUntil = 0;
      return b;
    });
    for (let t = 0; t < 150; t += 1 / 30) {
      g.time = t;
      for (const b of bots) b.update(1 / 30);
    }
    let arrived = 0;
    for (const b of bots) {
      const nd = Math.min(...mgr.points.map((p) => Math.hypot(b.pos.x - p.pos.x, b.pos.z - p.pos.z)));
      if (nd < 6) arrived++;
    }
    assert(arrived === bots.length, `要塞${rotated ? '（换边）' : ''}：全队 5 个 AI 均抵达据点圈内（${arrived}/5）`);
  }
}

// ---------- AI 手雷：中距离投掷 + 友军误伤规避 + 射程门限 ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const mkNadeGame = (friends) => ({
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    buildingsMeta: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {},
    botFire() {},
    thrown: [],
    throwGrenade(origin, dir, thrower) { this.thrown.push({ origin, dir, thrower }); },
    target: null,
    getEnemiesOf() { return [this.target]; },
    getFriendsOf() { return friends; },
    captureMgr: null,
  });
  const runBot = (g, bot, seconds) => {
    for (let t = 0; t < seconds; t += 1 / 30) { g.time = t; bot.update(1 / 30); }
  };

  // ① 20m 可见敌人：冷却到点即扔
  {
    const g = mkNadeGame([]);
    g.target = { pos: new THREE.Vector3(0, 0, -20), alive: true, team: 'B', vel: new THREE.Vector3() };
    const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
    bot.protectUntil = 0;
    bot.brain.nadeCd = 0.01;
    runBot(g, bot, 3);
    assert(g.thrown.length >= 1 && g.thrown[0].thrower === bot, 'AI 对中距离敌人投掷手雷');
    assert(g.thrown[0].dir.z < -0.9, 'AI 手雷方向朝向目标');
  }
  // ② 落点旁有友军：不扔（防止误伤）
  {
    const ally = { pos: new THREE.Vector3(1, 0, -20), alive: true, team: 'A' };
    const g = mkNadeGame([ally]);
    g.target = { pos: new THREE.Vector3(0, 0, -20), alive: true, team: 'B', vel: new THREE.Vector3() };
    const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
    bot.protectUntil = 0;
    bot.brain.nadeCd = 0.01;
    runBot(g, bot, 3);
    assert(g.thrown.length === 0, 'AI 手雷：友军贴靠目标时不扔（防误伤）');
  }
  // ③ 距离过近（<13m，会炸到自己）：不扔
  {
    const g = mkNadeGame([]);
    g.target = { pos: new THREE.Vector3(0, 0, -6), alive: true, team: 'B', vel: new THREE.Vector3() };
    const bot = new Bot(g, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
    bot.protectUntil = 0;
    bot.brain.nadeCd = 0.01;
    runBot(g, bot, 3);
    assert(g.thrown.length === 0, 'AI 手雷：目标过近不扔（防自爆）');
  }
}

// ---------- 地图 180° 旋转：两侧出生点可玩 ----------
{
  const { rotateMap180 } = await import('./js/world/mapTransform.js');
  const map = buildMap('fortress', fakeScene);
  const spawnsA0 = map.spawnsA.map((v) => v.clone());
  const pts0 = map.points.map((p) => ({ id: p.id, pos: p.pos.clone(), route: p.route ? p.route.map((v) => v.clone()) : null }));
  rotateMap180(map);

  // 出生点/据点坐标全部翻转
  assert(map.spawnsA.every((v, i) => v.x === -spawnsA0[i].x && v.z === -spawnsA0[i].z), '旋转后 A 方出生点全部镜像');
  assert(map.points.every((p, i) => p.pos.x === -pts0[i].pos.x && p.pos.z === -pts0[i].pos.z), '旋转后据点位置全部镜像');
  // 碰撞体 min/max 重排有效
  assert(map.colliders.every((b) => b.min.x < b.max.x && b.min.y <= b.max.y && b.min.z < b.max.z), '旋转后碰撞体 AABB 仍然有效');
  // 归属不变（A 仍我方、E 仍敌方），且跟随位置一起换边
  const mgrR = new CaptureManager(map.points, fakeScene, null);
  assert(mgrR.countOwned('A') === 1 && mgrR.countOwned('B') === 1, '旋转后据点归属不变（位置换边）');
  // 楼房元数据同步翻转（AI 院门寻路依赖）：中心取反、门朝向对调、偏移取反
  const F = RULES.mapScale;
  const bdR = map.builder.buildings.find((b) => b.twoFloor);
  assert(bdR && Math.abs(bdR.cx + 7 * F) < 0.6 && Math.abs(bdR.cz + 5 * F) < 0.6, '旋转后楼房元数据中心翻转');
  assert(bdR.doors.some(([f, o]) => f === 'E' && Math.abs(o) < 0.01)
    && bdR.doors.some(([f, o]) => f === 'N' && Math.abs(o - 2.8 * F) < 0.2),
    '旋转后楼房门朝向/偏移翻转');
  // 旋转后的出生点不卡墙
  let stuckR = 0;
  for (const sp of [...map.spawnsA, ...map.spawnsB]) {
    const before = sp.clone();
    resolveCollisions(sp, 0.42, map.colliders);
    if (before.distanceTo(sp) > 0.01) stuckR++;
  }
  assert(stuckR === 0, `旋转后出生点无卡墙（${stuckR} 个冲突）`);
  // 视觉网格同步镜像（用户反馈"小地图变了大地图没变"回归）：组内网格世界坐标必须翻转
  {
    const m0 = map.group.children.find((c) => c.isMesh && (Math.abs(c.position.x) > 1 || Math.abs(c.position.z) > 1));
    const w = m0.getWorldPosition(new THREE.Vector3());
    const exp = m0.position.clone();
    exp.x *= -RULES.mapScale; exp.z *= -RULES.mapScale; // 期望：缩放后再镜像
    assert(Math.abs(w.x - exp.x) < 1e-4 && Math.abs(w.z - exp.z) < 1e-4,
      `旋转后视觉网格世界坐标镜像（实际 ${w.x.toFixed(1)},${w.z.toFixed(1)}）`);
  }
  // 旋转后的二楼登楼路径仍可达（步行模拟）
  const dR = mgrR.points.find((p) => p.id === 'D');
  const pos = dR.route[0].clone(); pos.y = 0;
  let okR = true;
  for (const wp of [...dR.route.slice(1), dR.pos]) {
    let reached = false;
    for (let i = 0; i < 700; i++) {
      const dx = wp.x - pos.x, dz = wp.z - pos.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.5) { reached = true; break; }
      pos.x += (dx / d) * 0.12;
      pos.z += (dz / d) * 0.12;
      pos.y = groundHeight(pos, 0.42, map.colliders);
      resolveCollisions(pos, 0.42, map.colliders);
    }
    if (!reached) { okR = false; break; }
  }
  assert(okR && Math.abs(pos.y - dR.pos.y) < 0.5, '旋转后二楼点沿路径仍可达');
  // 六张图旋转后出生点全部合法
  for (const key of MAP_KEYS) {
    const m2 = buildMap(key, fakeScene);
    rotateMap180(m2);
    let bad = 0;
    for (const sp of [...m2.spawnsA, ...m2.spawnsB]) {
      const before = sp.clone();
      resolveCollisions(sp, 0.42, m2.colliders);
      if (before.distanceTo(sp) > 0.01) bad++;
    }
    assert(bad === 0, `${key}: 旋转后出生点全部合法（${bad} 个冲突）`);
  }
}

// ---------- 手雷物理 ----------
{
  const scene = { add() {}, remove() {} };
  const g = new Grenade(
    new THREE.Vector3(0, 1.6, 0),
    new THREE.Vector3(0, 0, -1).normalize(),
    { team: 'A', name: 'tester' },
    scene
  );
  assert(Math.abs(g.timer - 2.6) < 1e-6, '手雷引信 2.6s');
  let bounced = false;
  let minY = Infinity;
  for (let t = 0; t < 2.7 && !g.dead; t += 1 / 60) {
    g.update(1 / 60, []);
    minY = Math.min(minY, g.pos.y);
    if (g.pos.y <= g.radius + 0.01 && g.vel.y > 0.5) bounced = true;
  }
  assert(bounced, '手雷落地后会弹起');
  assert(minY >= g.radius - 1e-6, '手雷不穿透地面');
  assert(g.dead, '手雷到时引爆（dead 标记）');
}

// ---------- FFA 地图加密（每图 FFA 版追加建筑/掩体，出生候选仍安全） ----------
{
  for (const key of MAP_KEYS) {
    const normal = buildMap(key, fakeScene);
    const ffa = buildMap(key, fakeScene, true);
    assert(ffa.colliders.length > normal.colliders.length,
      `${key}: FFA 版地图追加掩体（+${ffa.colliders.length - normal.colliders.length} 个碰撞体）`);
    assert(ffa.points.length === normal.points.length, `${key}: FFA 版据点数量不变`);
    const cands = [...ffa.spawnsA, ...ffa.spawnsB];
    for (const p of ffa.points) cands.push(resolvePointSpawn(p.pos, ffa.colliders));
    let bad = 0;
    for (const c of cands) {
      if (!isPosFree(c.x, c.z, 0.42, ffa.colliders, c.y || 0)) bad++;
      if (Math.abs(c.x) > RULES.mapBounds || Math.abs(c.z) > RULES.mapBounds) bad++;
    }
    assert(bad === 0, `${key}: FFA 版 49 个出生候选全部安全（${bad} 个异常）`);
  }
}

// ---------- 手雷击飞尸体（AI 被炸死后高抛物线飞出再落地） ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const game = {
    time: 100,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {}, explosion() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    respawnBot() {},
    player: { alive: false, eyePos: new THREE.Vector3(999, 0, 999) },
    bots: [],
  };
  const bot = new Bot(game, 'B', AI_LEVELS.normal, new THREE.Vector3(1.5, 0, 0), 'rifle');
  bot.protectUntil = 0;
  game.bots.push(bot);
  const gr = new Grenade(new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(0, 1, 0), null, fakeScene);
  gr.explode(game);
  assert(!bot.alive, '手雷近爆炸死 AI');
  assert(bot._launch && bot._launch.vy > 8, `AI 尸体获得向上击飞速度（vy=${bot._launch ? bot._launch.vy.toFixed(1) : 0}）`);
  let apex = 0, steps = 0;
  while (bot._launch && steps < 600) { bot.update(1 / 60); apex = Math.max(apex, bot.pos.y); steps++; }
  assert(bot._launch === null, `击飞尸体 ${(steps / 60).toFixed(2)}s 内落地（<10s）`);
  assert(apex > 2.2, `尸体高抛物线顶点 ${apex.toFixed(2)}m（明显高于普通跳跃）`);
  assert(Math.abs(bot.pos.y) < 1e-6, '尸体落地后停在地面');

  // 子弹击杀不触发击飞（回归：普通死亡直接平躺）
  const game2 = { ...game, bots: [] };
  const bot2 = new Bot(game2, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  bot2.protectUntil = 0;
  bot2.damage(999, new THREE.Vector3(5, 0, 0), null);
  assert(!bot2.alive && bot2._launch === null, '普通枪击杀死后不击飞');
}

// ---------- 副武器（手枪/匕首）与武器切换 ----------
{
  // ① 配置完整性
  assert(SIDEARMS.pistol && SIDEARMS.pistol.mag > 0 && !SIDEARMS.pistol.melee, '手枪配置存在且有弹药');
  assert(SIDEARMS.knife && SIDEARMS.knife.melee === true && SIDEARMS.knife.range > 0, '匕首配置存在（近战+距离）');

  const { Weapon } = await import('./js/entities/weapon.js');
  const cam = new THREE.PerspectiveCamera();

  // ② 手枪：射击耗弹 + 换弹补满
  const pw = new Weapon(SIDEARMS.pistol, cam);
  const shot = pw.tryFire(new THREE.Vector3(0, 0, -1));
  assert(shot && !shot.melee && pw.mag === SIDEARMS.pistol.mag - 1, '手枪射击消耗弹药');
  pw.mag = 0;
  pw.startReload();
  assert(pw.reloading, '手枪空弹可换弹');
  for (let t = 0; t < SIDEARMS.pistol.reloadTime + 0.2; t += 1 / 60) pw.update(1 / 60, false, 0, false);
  assert(!pw.reloading && pw.mag === SIDEARMS.pistol.mag, '手枪换弹补满弹匣');

  // ③ 匕首：挥砍返回近战标记，无弹药消耗、永不换弹
  const kw = new Weapon(SIDEARMS.knife, cam);
  const kshot = kw.tryFire(new THREE.Vector3(0, 0, -1));
  assert(kshot && kshot.melee === true, '匕首挥砍返回近战标记');
  assert(kw._swingT >= 0, '匕首触发挥砍动画');
  kw.startReload();
  assert(!kw.reloading, '匕首无换弹流程');
  // 挥砍节奏限制（rpm=110 → 间隔约 0.55s）
  assert(kw.tryFire(new THREE.Vector3(0, 0, -1)) === null, '匕首挥砍有攻速间隔');

  // ④ 玩家三槽切换（滚轮循环 + 数字直选 + 可见性互斥）
  const { Player } = await import('./js/entities/player.js');
  const g4 = {
    time: 100,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
  };
  const pl = new Player(g4, 'rifle');
  assert(pl.weapons.length === 3 && pl.weapon === pl.weapons[0] && pl.activeSlot === 0, '玩家持有三把武器，默认主武器');
  pl.switchWeapon(1);
  assert(pl.weapon.spec.model === 'pistol', '滚轮向下 → 手枪');
  pl.switchWeapon(1);
  assert(pl.weapon.spec.model === 'knife', '再滚 → 匕首');
  pl.switchWeapon(1);
  assert(pl.weapon === pl.weapons[0], '循环回主武器');
  pl.switchWeapon(-1);
  assert(pl.weapon.spec.model === 'knife', '滚轮向上反向切换');
  pl.switchTo(0);
  assert(pl.activeSlot === 0, '数字键 1 直选主武器');
  const visCount = pl.weapons.filter((w) => w.group.visible).length;
  assert(visCount === 1, '任一时刻只有一把武器视模可见');
  // 切换打断换弹
  pl.weapon.mag = 3;
  pl.weapon.startReload();
  assert(pl.weapon.reloading, '主武器换弹中');
  pl.switchWeapon(1);
  assert(!pl.weapons[0].reloading && pl.weapons[0].magMesh.visible, '切换武器打断换弹并复位弹匣');
  // 重生重置全部武器并切回主武器
  pl.spawn(new THREE.Vector3(0, 0, 0), 0);
  assert(pl.activeSlot === 0 && pl.weapon.mag === pl.spec.mag && pl.weapons[1].mag === SIDEARMS.pistol.mag,
    '重生重置全部武器弹药并切回主武器');

  // ⑤ 近战目标选择（扇形/距离/遮挡）
  const origin = new THREE.Vector3(0, 1.6, 0);
  const dirN = new THREE.Vector3(0, 0, -1);
  const t1 = { center: new THREE.Vector3(0, 1.5, -2), ref: 'near' };
  const t2 = { center: new THREE.Vector3(0, 1.5, 3), ref: 'behind' };
  const t3 = { center: new THREE.Vector3(0, 1.5, -8), ref: 'far' };
  assert(pickMeleeTarget(origin, dirN, [t1, t2, t3], [], 2.6)?.ref === 'near', '匕首命中面前最近目标');
  assert(pickMeleeTarget(origin, dirN, [t2], [], 2.6) === null, '背后目标不可命中');
  assert(pickMeleeTarget(origin, dirN, [t3], [], 2.6) === null, '超程目标不可命中');
  const wall = new THREE.Box3(new THREE.Vector3(-1, 0, -1.5), new THREE.Vector3(1, 3, -1));
  assert(pickMeleeTarget(origin, dirN, [t1], [wall], 2.6) === null, '墙体遮挡不可命中');
}

// ---------- AI 副武器（贴脸拔刀 / 狙击近身换手枪）与灵敏度范围 ----------
{
  // ① 灵敏度范围：单调递增且高档位明显更跟手（修复"鼠标不灵敏"）
  assert(sensToRad(50) > sensToRad(25) && sensToRad(100) > sensToRad(50), '灵敏度随滑条单调递增');
  assert(sensToRad(100) >= 0.0085 && sensToRad(50) > 0.004, `灵敏度范围加宽（50档=${sensToRad(50).toFixed(4)} rad/px）`);

  const { Bot } = await import('./js/entities/bot.js');
  const mkCombatGame = (enemy, calls) => ({
    time: 100,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: [],
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    meleeAttack(...a) { calls.melee.push(a); },
    botFire(...a) { calls.fire.push(a); },
    getEnemiesOf: () => [enemy],
    getFriendsOf: () => [],
    captureMgr: null,
  });
  const driveBrain = (bot, game, frames = 30) => {
    bot.protectUntil = 0;
    bot.brain.reactionTimer = -1;
    bot.brain.burstCooldown = 0;
    bot.brain.thinkInterval = 999; // 锁定低频思考，手动指定目标
    bot.yaw = 0;                   // forward=(0,0,-1)，正对 -z 方向目标
    bot.timeSinceShot = 99;
    for (let i = 0; i < frames; i++) bot.brain.update(1 / 60, game);
  };

  // ② 贴脸（2m）→ 拔刀挥砍不开枪，且持续逼近
  const calls1 = { melee: [], fire: [] };
  const enemy1 = { pos: new THREE.Vector3(0, 0, -2), alive: true, team: 'B', vel: new THREE.Vector3() };
  const g1 = mkCombatGame(enemy1, calls1);
  const bot1 = new Bot(g1, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  bot1.brain.target = enemy1;
  driveBrain(bot1, g1);
  assert(calls1.melee.length > 0 && calls1.fire.length === 0, 'AI 贴脸拔刀挥砍（不开枪）');
  assert(calls1.melee[0][3].melee === true && calls1.melee[0][3].damage < SIDEARMS.knife.damage,
    'AI 匕首与玩家同机制（伤害按 AI 系数收敛）');
  assert(bot1.moveInput.lengthSq() > 0.1 && bot1.moveInput.z < -0.5, 'AI 拔刀时持续向目标逼近');

  // ③ 狙击兵 15m → 换手枪（specOverride 传给 botFire）
  const calls2 = { melee: [], fire: [] };
  const enemy2 = { pos: new THREE.Vector3(0, 0, -15), alive: true, team: 'B', vel: new THREE.Vector3() };
  const g2 = mkCombatGame(enemy2, calls2);
  const bot2 = new Bot(g2, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'sniper');
  bot2.brain.target = enemy2;
  driveBrain(bot2, g2);
  assert(calls2.fire.length > 0 && calls2.melee.length === 0, '狙击 AI 近身改为手枪射击');
  assert(calls2.fire[0][3] === SIDEARMS.pistol, 'botFire 收到手枪规格覆盖');

  // ④ 步枪兵 15m → 仍用主武器（回归：specOverride 为 null）
  const calls3 = { melee: [], fire: [] };
  const enemy3 = { pos: new THREE.Vector3(0, 0, -15), alive: true, team: 'B', vel: new THREE.Vector3() };
  const g3 = mkCombatGame(enemy3, calls3);
  const bot3 = new Bot(g3, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  bot3.brain.target = enemy3;
  driveBrain(bot3, g3);
  assert(calls3.fire.length > 0 && calls3.fire[0][3] === null, '步枪 AI 中距离仍用主武器');

  // ⑤ 狙击兵 40m → 仍用主武器（回归：远距离不切手枪）
  const calls4 = { melee: [], fire: [] };
  const enemy4 = { pos: new THREE.Vector3(0, 0, -40), alive: true, team: 'B', vel: new THREE.Vector3() };
  const g4 = mkCombatGame(enemy4, calls4);
  const bot4 = new Bot(g4, 'A', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'sniper');
  bot4.brain.target = enemy4;
  driveBrain(bot4, g4);
  assert(calls4.fire.length > 0 && calls4.fire[0][3] === null, '狙击 AI 远距离仍用狙击枪');
}

// ---------- 三楼据点：城市/村落 D 点位于三楼且登楼路径五段 ----------
{
  for (const key of ['city', 'village']) {
    const map = buildMap(key, fakeScene);
    const d = map.points.find((p) => p.id === 'D');
    assert(d.pos.y > 6, `${key}: D 点为三楼据点（高度 ${d.pos.y.toFixed(1)}）`);
    assert(d.route && d.route.length === 5, `${key}: 三楼登楼路径五段（楼口→一跑脚→二楼台→二跑脚→三楼台）`);
    // 三楼板在点中心下方提供站立面
    const sup = groundHeight(new THREE.Vector3(d.pos.x, d.pos.y + 0.3, d.pos.z), 0.42, map.colliders);
    assert(Math.abs(sup - d.pos.y) < 0.4, `${key}: 三楼据点中心可站立（支撑面 ${sup.toFixed(2)}）`);
  }
  // 要塞 D 仍为二楼碉堡（回归：不受三楼改动影响）
  const fz = buildMap('fortress', fakeScene);
  const d = fz.points.find((p) => p.id === 'D');
  assert(d.pos.y > 2 && d.pos.y < 5 && d.route.length === 3, '要塞: D 点保持二楼碉堡三段路径');
}

// ---------- AI 攻防分流：已占点防守 ≤2 人，其余进攻非己方点 ----------
{
  const { Bot } = await import('./js/entities/bot.js');
  const map = buildMap('ruins', fakeScene);
  const mgr = new CaptureManager(map.points, fakeScene, null);
  const g = {
    time: 0,
    engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
    colliders: map.colliders,
    buildingsMeta: map.builder.buildings,
    hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
    effects: { addShake() {} },
    onKill() {}, onPlayerDeath() {}, applyRecoilShake() {}, fireHitscan() {}, throwGrenade() {},
    getEnemiesOf: () => [], captureMgr: mgr,
  };
  const bots = map.spawnsA.slice(0, 20).map((sp) => {
    const b = new Bot(g, 'A', AI_LEVELS.normal, sp.clone(), 'rifle');
    b.protectUntil = 0;
    return b;
  });
  g.bots = bots;
  // 连跑两轮思考：第一轮各自选点，第二轮按分配结果分流
  for (const b of bots) b.brain._think(g);
  for (const b of bots) b.brain._think(g);
  const owned = mgr.points.filter((p) => p.owner === 'A');
  for (const p of owned) {
    const defenders = bots.filter((b) => b.brain.objective === p).length;
    assert(defenders <= 2, `AI 防守分流：己方 ${p.id} 点防守 ≤2 人（实际 ${defenders}）`);
  }
  const attackers = bots.filter((b) => b.brain.objective && b.brain.objective.owner !== 'A').length;
  assert(attackers >= 14, `AI 进攻欲望：20 人中至少 14 人进攻非己方点（实际 ${attackers}）`);
  // 进攻分流：单一目标点进攻人数 ≤6（无敌军交战时）
  for (const p of mgr.points) {
    const n = bots.filter((b) => b.brain.objective === p).length;
    assert(n <= 6, `AI 进攻分流：单点进攻 ≤6 人（${p.id} 实际 ${n}）`);
  }
}

// ---------- 散布掩体：六图均加密障碍物且确定性一致 ----------
{
  for (const key of MAP_KEYS) {
    const m1 = buildMap(key, fakeScene);
    const m2 = buildMap(key, fakeScene);
    assert(Math.abs(m1.colliders.length - m2.colliders.length) <= 10, `${key}: 散布掩体确定性（两次构建碰撞体数 ${m1.colliders.length}/${m2.colliders.length}，容差 10 覆盖废墟随机装饰）`);
    assert(m1.colliders.length > 90, `${key}: 掩体加密（碰撞体 ${m1.colliders.length} > 90）`);
  }
}

console.log(failures === 0 ? '\n✅ 运行时测试全部通过' : `\n⚠ ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
