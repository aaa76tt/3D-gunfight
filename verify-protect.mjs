/**
 * 临时排查：出生保护是否真的生效（直接实例化 Player/Bot 走真实 damage 路径）
 */
globalThis.window = { devicePixelRatio: 1 };
const THREE = await import('./vendor/three.module.js');
const { Player } = await import('./js/entities/player.js');
const { Bot } = await import('./js/entities/bot.js');
const { AI_LEVELS, RULES } = await import('./js/config.js');

const fakeScene = { add() {}, remove() {}, background: null, fog: null };
const mkGame = () => ({
  time: 100,
  engine: { scene: fakeScene, camera: new THREE.PerspectiveCamera() },
  colliders: [],
  hud: { hint() {}, damageFlash() {}, showRespawn() {}, hitmarker() {} },
  effects: { addShake() {} },
  onKill() {},
  onPlayerDeath() {},
  applyRecoilShake() {},
  fireHitscan() {},
  throwGrenade() {},
});

// ---------- 玩家 ----------
{
  const game = mkGame();
  const p = new Player(game, 'rifle');
  p.spawn(new THREE.Vector3(0, 0, 0), 0);
  console.log(`玩家 protectUntil=${p.protectUntil}（game.time=${game.time}），protected=${p.protected}`);

  p.damage(50, new THREE.Vector3(), null);
  console.log(`保护期被打 50 伤害 → hp=${p.hp} ${p.hp === 100 ? '✔ 免疫生效' : '❌ 保护失效！'}`);

  game.time += RULES.spawnProtect + 0.1; // 保护期过后
  p.damage(50, new THREE.Vector3(), null);
  console.log(`保护期后被打 50 伤害 → hp=${p.hp} ${p.hp === 50 ? '✔ 正常掉血' : '❌ 异常！'}`);

  // 重生再保护
  p.hp = 100; p.alive = true;
  p.spawn(new THREE.Vector3(5, 0, 5), 0);
  console.log(`重生后 protected=${p.protected} ${p.protected ? '✔ 重生保护恢复' : '❌ 重生无保护！'}`);
}

// ---------- AI ----------
{
  const game = mkGame();
  const b = new Bot(game, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  console.log(`AI protectUntil=${b.protectUntil.toFixed(1)}（game.time=${game.time}）`);

  b.damage(50, new THREE.Vector3(), null);
  console.log(`保护期被打 50 伤害 → hp=${b.hp} ${b.hp === 100 ? '✔ 免疫生效' : '❌ 保护失效！'}`);

  game.time += RULES.spawnProtect + 0.1;
  b.damage(50, new THREE.Vector3(), null);
  console.log(`保护期后被打 50 伤害 → hp=${b.hp} ${b.hp === 50 ? '✔ 正常掉血' : '❌ 异常！'}`);

  // AI 开火解除自身保护
  const game2 = mkGame();
  const b2 = new Bot(game2, 'B', AI_LEVELS.normal, new THREE.Vector3(0, 0, 0), 'rifle');
  b2.protectUntil = 0; // 模拟 botFire 中的解除
  b2.damage(50, new THREE.Vector3(), null);
  console.log(`AI 开火后被打 → hp=${b2.hp} ${b2.hp === 50 ? '✔ 开火解除保护生效' : '❌ 异常！'}`);
}
