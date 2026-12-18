'use strict';

/**
 * 端到端加密同步验证
 * 1. 合并规则：新增 / 修改 / 删除 / 冲突
 * 2. 端到端加密：同口令可解密，异口令不可；密文里搜不到联系人明文
 * 3. 转发服务器：只透传密文，不落盘、不记录明文
 * 4. 两台模拟客户端完成一次完整双向同步并收敛
 *
 * 运行：node test/e2e.test.js
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const S = require('../client/core.js');

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail || '' });
  console.log((cond ? '  PASS  ' : '  FAIL  ') + name + (detail && !cond ? '  [' + detail + ']' : ''));
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

const ROOM = 'ABC123';
const SECRET = 'shared-secret-2026';
const PLAIN_NAME = '绝密张三';

function contact(id, name, phone, org, updatedAt, deleted) {
  return { id: id, name: name, phones: [phone], emails: [], org: org, note: '', updatedAt: updatedAt, deleted: !!deleted };
}

async function waitFor(fn, timeout) {
  const end = Date.now() + (timeout || 3000);
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(30);
  }
  return false;
}

async function main() {
  // ---------- A. 合并规则 ----------
  {
    const l = [contact('p:13800000001', '张三', '13800000001', '玖智科技', '2026-12-18T09:00:00Z')];
    const r = [contact('p:13900009999', '李四', '13900009999', '爱智运', '2026-12-18T09:00:00Z')];
    const m = S.merge(l, r);
    check('双向新增：各自补到对端，无冲突', m.applyToLocal.length === 1 && m.applyToRemote.length === 1
      && m.applyToLocal[0].contact.name === '李四' && m.applyToRemote[0].contact.name === '张三' && m.conflicts.length === 0);
  }
  {
    const old = contact('p:13800000001', PLAIN_NAME, '13800000001', '旧单位', '2026-12-18T09:00:00Z');
    const fresh = contact('p:13800000001', PLAIN_NAME, '13800000001', '新单位', '2026-12-18T10:00:00Z');
    const m = S.merge([old], [fresh]);
    check('修改冲突按时间：较新一方覆盖较旧一方', m.applyToLocal.length === 1 && m.applyToLocal[0].contact.org === '新单位' && m.conflicts.length === 0);
  }
  {
    const tombstone = contact('p:13800000001', PLAIN_NAME, '13800000001', '', '2026-12-18T11:00:00Z', true);
    const live = contact('p:13800000001', PLAIN_NAME, '13800000001', '单位', '2026-12-18T09:00:00Z');
    const m = S.merge([live], [tombstone]);
    check('删除墓碑较新：删除传播到本地', m.applyToLocal.length === 1 && m.applyToLocal[0].action === 'delete' && m.conflicts.length === 0);
  }
  {
    const a = contact('p:13800000001', PLAIN_NAME, '13800000001', '单位A', '2026-12-18T10:00:00Z');
    const b = contact('p:13800000001', PLAIN_NAME, '13800000001', '单位B', '2026-12-18T10:00:00Z');
    const m = S.merge([a], [b]);
    check('同时间不同内容：识别为冲突，不自动覆盖', m.conflicts.length === 1 && m.applyToLocal.length === 0 && m.applyToRemote.length === 0);
  }
  {
    const same = contact('p:13800000001', PLAIN_NAME, '13800000001', '单位', '2026-12-18T10:00:00Z');
    const m = S.merge([same], [Object.assign({}, same)]);
    check('字段一致：跳过不产生变更', m.summary.unchanged === 1 && m.applyToLocal.length === 0 && m.applyToRemote.length === 0);
  }

  // ---------- A2. 误删除 / 重复联系人防护 ----------
  {
    const live = contact('p:13900009999', '李四', '13900009999', '爱智运', '2026-12-18T10:00:00Z');
    const tomb = [{ id: 'p:13900009999', updatedAt: '2026-12-18T11:00:00.000Z' }];
    const m = S.merge([live], [], [], tomb);
    check('删除墓碑较新：删除传播到本地（不会被对端复活）',
      m.applyToLocal.length === 1 && m.applyToLocal[0].action === 'delete' && m.conflicts.length === 0);
  }
  {
    const fresh = contact('p:13900009999', '李四', '13900009999', '爱智运', '2026-12-18T12:00:00Z');
    const tomb = [{ id: 'p:13900009999', updatedAt: '2026-12-18T11:00:00Z' }];
    const m = S.merge([fresh], [], [], tomb);
    check('删除墓碑较旧：本地较新版本保留并反向补回对端', m.applyToLocal.length === 0 && m.applyToRemote.length === 1 && m.applyToRemote[0].action === 'upsert');
  }
  {
    const a = contact('id-a', '张三', '13800000001', '', '2026-12-18T10:00:00Z');
    const b = contact('id-b', '张三', '13800000001', '', '2026-12-18T10:01:00Z');
    const m = S.merge([a], [b]);
    check('两端 ID 不同但手机号相同：按身份归并，不产生重复',
      m.applyToLocal.length === 0 && m.applyToRemote.length === 0 && m.summary.unchanged === 1,
      JSON.stringify(m));
    check('findDuplicates 能识别已存在的重复联系人', S.findDuplicates([a, b]).length === 1);
  }
  {
    const t1 = S.normalizeTime('2026-12-18T10:00:00Z');
    const t2 = S.normalizeTime('2026-12-18T10:00:00.000Z');
    check('时间格式统一为 ISO 毫秒，避免字典序误判', t1 === t2 && t1 === '2026-12-18T10:00:00.000Z', t1 + ' vs ' + t2);
  }
  {
    const plan = { applyToLocal: [
      { action: 'delete', id: '1' }, { action: 'delete', id: '2' }, { action: 'delete', id: '3' },
      { action: 'delete', id: '4' }, { action: 'delete', id: '5' }
    ], applyToRemote: [], conflicts: [] };
    check('风险判定：删除 5 个本地联系人触发二次确认', S.assessRisk(plan).highRisk === true && S.assessRisk(plan).localDeletes === 5);
  }

  // ---------- B. 端到端加密 ----------
  let keyA, keyB, wrongKey;
  {
    keyA = await S.deriveKey(ROOM, SECRET);
    keyB = await S.deriveKey(ROOM, SECRET);
    wrongKey = await S.deriveKey(ROOM, 'wrong-password');
    const msg = { type: 'snapshot', contacts: [{ name: PLAIN_NAME, phones: ['13800000001'] }] };
    const cipher = await S.encryptJSON(keyA, msg);
    const plain = await S.decryptJSON(keyB, cipher);
    check('同房间同口令派生相同密钥，密文可解密', plain.contacts[0].name === PLAIN_NAME);
    check('密文里搜不到联系人明文', cipher.indexOf(PLAIN_NAME) < 0 && Buffer.from(cipher, 'base64').toString('utf8').indexOf(PLAIN_NAME) < 0, cipher.slice(0, 60));
    let rejected = false;
    try { await S.decryptJSON(wrongKey, cipher); } catch (_) { rejected = true; }
    check('错误口令无法解密（AES-GCM 认证失败）', rejected);
    const cipher2 = await S.encryptJSON(keyA, msg);
    check('相同明文两次加密产生不同密文（随机 IV）', cipher !== cipher2);
  }

  // ---------- C. 启动真实转发服务器 ----------
  const tmp = path.join(os.tmpdir(), 'e2e-relay-test-' + Date.now());
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const port = await new Promise(function (resolve, reject) {
    const s = require('node:net').createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', function () { const p = s.address().port; s.close(function () { resolve(p); }); });
  });
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'relay', 'server.js')], {
    cwd: tmp,
    env: Object.assign({}, process.env, { PORT: String(port), HOST: '127.0.0.1' }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  child.stdout.on('data', function (d) { serverLog += d.toString(); });
  child.stderr.on('data', function (d) { serverLog += d.toString(); });

  let ready = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/healthz'); if (r.ok) { ready = true; break; } } catch (_) { /* retry */ }
    await sleep(50);
  }
  if (!ready) { console.error('转发服务器未启动:\n' + serverLog); child.kill(); process.exit(1); }

  try {
    const received = [];
    const statuses = [];
    const outgoing = [];

    function makeClient(device) {
      const c = new S.RelayClient({
        url: 'ws://127.0.0.1:' + port + '/ws',
        room: ROOM,
        device: device,
        key: device === 'A' ? keyA : keyB,
        onPlain: function (plain, from) { received.push({ device: device, plain: plain, from: from }); },
        onStatus: function (st) { statuses.push({ device: device, state: st.state, code: st.code }); }
      });
      const origSend = c.ws ? null : null;
      return c;
    }

    const A = makeClient('A');
    const B = makeClient('B');
    await A.connect();
    await B.connect();
    check('两个客户端都连上并配对', await waitFor(function () { return !!A.peer && !!B.peer; }), JSON.stringify({ a: A.peer, b: B.peer }));

    // 同一设备重连：旧连接断开不能把新连接从房间踢掉
    const A2 = new S.RelayClient({
      url: 'ws://127.0.0.1:' + port + '/ws', room: ROOM, device: 'A', key: keyA,
      onPlain: function (p, f) { received.push({ device: 'A', plain: p, from: f }); }, onStatus: function () {}
    });
    await A2.connect();
    A.close();
    await sleep(200);
    check('同设备重连后，旧连接关闭不影响新连接与对端配对', !!A2.peer && !!B.peer && B.peer === 'A', JSON.stringify({ a2: A2.peer, b: B.peer }));
    const A2OrigSend = A2.ws.send.bind(A2.ws);
    A2.ws.send = function (t) { outgoing.push(t); return A2OrigSend(t); };
    await A2.sendPlain(S.snapshot([contact('p:13800000001', '重连后联系人', '13800000001', '', '2026-12-18T10:00:00Z')], 'A', 2));
    check('重连后的新连接仍能向对端发送密文', await waitFor(function () {
      return received.some(function (r) { return r.device === 'B' && r.plain.seq === 2; });
    }));

    // 监听 A 的每一次WebSocket发送，检查服务器拿到的是密文
    const orig = A2.ws.send.bind(A2.ws);
    A2.ws.send = function (text) { outgoing.push(text); return orig(text); };

    const localA = [contact('p:13800000001', PLAIN_NAME, '13800000001', '玖智科技', '2026-12-18T10:00:00Z')];
    const snapA = S.snapshot(localA, 'A', 1);
    await A2.sendPlain(snapA);
    check('对端收到并解密快照', await waitFor(function () { return received.some(function (r) { return r.device === 'B' && r.plain.type === 'snapshot' && r.plain.contacts[0].name === PLAIN_NAME; }); }), JSON.stringify(received.map(function (r) { return r.device + ':' + r.plain.type; })));
    const bRecv = received.find(function (r) { return r.device === 'B' && r.plain.type === 'snapshot' && r.plain.contacts[0].name === PLAIN_NAME; });
    check('解密后的联系人与原文一致', bRecv && bRecv.plain.contacts[0].name === PLAIN_NAME);

    // 服务器收到的原始帧里不能出现明文
    const rawFrames = outgoing.join('\n');
    check('转发帧中不含联系人明文（服务器只见密文）', rawFrames.indexOf(PLAIN_NAME) < 0);
    check('服务器进程日志中不含联系人明文', serverLog.indexOf(PLAIN_NAME) < 0);
    check('服务器目录未产生任何文件', fs.readdirSync(tmp).length === 0, fs.readdirSync(tmp).join(','));

    // 完整双向收敛：B 有另一个联系人，收到 A 快照后回传自己的快照
    const localB = [contact('p:13900009999', '李四', '13900009999', '爱智运', '2026-12-18T10:01:00Z')];
    const mergeB = S.merge(localB, bRecv.plain.contacts);
    const afterB = S.applyActions(localB, mergeB.applyToLocal);
    check('B 端合并后拥有两个联系人', afterB.length === 2, JSON.stringify(afterB.map(function (c) { return c.name; })));
    await B.sendPlain(S.snapshot(afterB, 'B', 1));
    check('A 端收到 B 的回传快照', await waitFor(function () { return received.some(function (r) { return r.device === 'A' && r.plain.type === 'snapshot'; }); }));
    const aRecv = received.find(function (r) { return r.device === 'A' && r.plain.type === 'snapshot'; });
    const mergeA = S.merge(localA, aRecv.plain.contacts);
    const afterA = S.applyActions(localA, mergeA.applyToLocal);
    check('A 端合并后也拥有两个联系人，双方收敛', afterA.length === 2 && afterA.map(function (c) { return c.id; }).sort().join('|') === afterB.map(function (c) { return c.id; }).sort().join('|'), JSON.stringify(afterA.map(function (c) { return c.name; })));

    // 对端离线：不应在服务器留下待转发消息
    const C = new S.RelayClient({
      url: 'ws://127.0.0.1:' + port + '/ws', room: 'ZZZ999', device: 'C', key: keyA,
      onPlain: function () {}, onStatus: function (st) { statuses.push({ device: 'C', state: st.state, code: st.code }); }
    });
    await C.connect();
    let offline = false;
    try { await C.sendPlain({ type: 'snapshot', contacts: [] }); } catch (e) { offline = true; }
    check('客户端对端离线时拒绝发送（本地不缓存）', offline);

    // 直接构造转发帧：服务器应回 peer-offline，且不缓存任何消息
    const relayErrors = [];
    C.ws.addEventListener('message', function (e) {
      try { const m = JSON.parse(e.data); if (m.type === 'error') relayErrors.push(m.code); } catch (_) { /* ignore */ }
    });
    C.ws.send(JSON.stringify({ type: 'relay', room: 'ZZZ999', to: 'NOT-THERE', payload: 'QUJDREVGRw==' }));
    check('服务器对不存在对端回 peer-offline，不缓存离线消息', await waitFor(function () { return relayErrors.indexOf('peer-offline') >= 0; }), relayErrors.join(','));

    A2.close(); B.close(); C.close();
    await sleep(100);
    check('两端断开后服务器仍无落盘文件', fs.readdirSync(tmp).length === 0);
  } finally {
    child.kill();
    await sleep(150);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter(function (r) { return !r.ok; });
  console.log('\n================ 测试汇总 ================');
  console.log('共 ' + results.length + ' 项，通过 ' + (results.length - failed.length) + ' 项，失败 ' + failed.length + ' 项');
  if (failed.length) {
    failed.forEach(function (f) { console.log('  FAILED: ' + f.name); });
    if (serverLog) console.log('--- 服务器日志 ---\n' + serverLog);
  }
  process.exit(failed.length ? 1 : 0);
}

main().catch(function (e) { console.error('测试异常终止:', e); process.exit(1); });
