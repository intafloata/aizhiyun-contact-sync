(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SyncCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /**
   * 端到端加密通讯录同步 · 客户端核心（浏览器 / Node 通用）
   * ----------------------------------------------------------------
   * 设计要点：
   *  1. 密钥只由两台手机从「房间号 + 共享口令」派生，服务器永远拿不到。
   *  2. 所有应用数据用 AES-GCM 256 加密后才交给转发服务器。
   *  3. 通讯录身份用规范化手机号优先，其次邮箱，最后姓名+单位哈希。
   *  4. 同步时先交换快照，做双向分析合并，再把变更计划应用到本地。
   *
   * 合并规则：
   *   - 只在一端存在且未删除 -> 补到另一端
   *   - 两端都有且字段一致 -> 跳过
   *   - 两端都有但字段不同 -> updatedAt 较新者胜；时间相同(±1s)视为冲突，交用户决定
   *   - 删除按墓碑(updatedAt)参与比较，较新的一方胜出
   */

  const SALT_PREFIX = 'aizhiyun-e2e-v1:';
  const PBKDF2_ROUNDS = 210000;

  function utf8(s) { return new TextEncoder().encode(String(s)); }
  function b64(bytes) {
    let out = '';
    for (const b of bytes) out += String.fromCharCode(b);
    return btoa(out);
  }
  function unb64(s) {
    const raw = atob(s);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  // ---------------------------------------------------------------- 通讯录规范化

  function normalizePhone(value) {
    let s = String(value == null ? '' : value).replace(/[^\d]/g, '');
    if (s.startsWith('0086')) s = s.slice(4);
    else if (s.startsWith('+86')) s = s.slice(3);
    else if (s.startsWith('86') && s.length > 11) s = s.slice(2);
    while (s.length > 11 && s.startsWith('0')) s = s.slice(1);
    return s;
  }

  function hash32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  // 统一成 ISO 毫秒格式，避免 "2026-12-18T10:00:00Z" 与 "2026-12-18T10:00:00.000Z"
  // 这类字典序误判（实测后者会被错误认为更早）
  function normalizeTime(value) {
    if (!value) return new Date().toISOString();
    const d = new Date(value);
    return isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
  }

  function contactId(c) {
    const phones = (c.phones || []).map(normalizePhone).filter(Boolean);
    if (phones.length) return 'p:' + phones[0];
    const emails = (c.emails || []).map(function (e) { return String(e).trim().toLowerCase(); }).filter(Boolean);
    if (emails.length) return 'e:' + emails[0];
    return 'n:' + hash32(String(c.name || '') + '|' + String(c.org || ''));
  }

  function canonical(c) {
    const out = {
      id: c.id || contactId(c),
      name: String(c.name || '').trim(),
      phones: (c.phones || []).map(normalizePhone).filter(Boolean),
      emails: (c.emails || []).map(function (e) { return String(e).trim().toLowerCase(); }).filter(Boolean),
      org: String(c.org || '').trim(),
      note: String(c.note || '').trim(),
      updatedAt: normalizeTime(c.updatedAt),
      deleted: !!c.deleted
    };
    return out;
  }

  function aliasesOf(c) {
    const out = [];
    for (const p of c.phones || []) out.push('p:' + p);
    for (const e of c.emails || []) out.push('e:' + String(e).toLowerCase());
    out.push('n:' + hash32(String(c.name || '') + '|' + String(c.org || '')));
    return out;
  }

  // 按「任一手机号 / 邮箱 / 姓名+单位」命中即视为同一人，避免两端 ID 不同造成重复联系人
  function buildIndex(list) {
    const map = new Map();
    const aliases = new Map();
    for (const raw of list || []) {
      const c = canonical(raw);
      const aliasList = aliasesOf(c);
      // 两端必须使用同一个确定性 ID：优先用身份别名（手机号/邮箱/姓名+单位），
      // 否则即使两个联系人是同一个人，也会因为各自原始 ID 不同而被当成两个人。
      const primary = c.id && /^(p:|e:|n:)/.test(c.id) ? c.id : aliasList[0];
      let id = primary;
      for (const a of aliasList) {
        if (aliases.has(a)) { id = aliases.get(a); break; }
      }
      c.id = id;
      const prev = map.get(id);
      if (!prev || c.updatedAt > prev.updatedAt) map.set(id, c);
      for (const a of aliasList) aliases.set(a, id);
    }
    return map;
  }

  function keyOf(list) { return buildIndex(list); }

  // 查找本机已存在的重复联系人（按任一手机号/邮箱/姓名+单位归组）
  function findDuplicates(list) {
    const groups = [];
    const seen = new Map();
    for (const raw of list || []) {
      const c = canonical(raw);
      const aliases = aliasesOf(c);
      let group = null;
      for (const a of aliases) {
        if (seen.has(a)) { group = seen.get(a); break; }
      }
      if (!group) { group = { id: 'dup-' + (groups.length + 1), contacts: [] }; groups.push(group); }
      if (!group.contacts.some(function (x) { return x.id === c.id; })) group.contacts.push(c);
      for (const a of aliases) seen.set(a, group);
    }
    return groups.filter(function (g) { return g.contacts.length > 1; });
  }

  function normalizeTombstones(list) {
    const m = new Map();
    for (const t of list || []) {
      if (!t) continue;
      const id = String(t.id || contactId(t));
      const ts = normalizeTime(t.updatedAt);
      if (!m.has(id) || ts > m.get(id)) m.set(id, ts);
    }
    return m;
  }

  function assessRisk(plan) {
    const localDeletes = (plan.applyToLocal || []).filter(function (a) { return a.action === 'delete'; }).length;
    const remoteDeletes = (plan.applyToRemote || []).filter(function (a) { return a.action === 'delete'; }).length;
    const adds = (plan.applyToLocal || []).filter(function (a) { return a.action === 'upsert'; }).length
      + (plan.applyToRemote || []).filter(function (a) { return a.action === 'upsert'; }).length;
    const total = localDeletes + remoteDeletes + adds + (plan.conflicts || []).length;
    return {
      localDeletes: localDeletes, remoteDeletes: remoteDeletes, adds: adds, total: total,
      highRisk: localDeletes >= 5 || total >= 20
    };
  }

  function sameFields(a, b) {
    const fields = ['name', 'org', 'note', 'deleted'];
    for (const f of fields) if (a[f] !== b[f]) return false;
    const arr = ['phones', 'emails'];
    for (const f of arr) {
      if ((a[f] || []).length !== (b[f] || []).length) return false;
      const x = (a[f] || []).slice().sort().join('|');
      const y = (b[f] || []).slice().sort().join('|');
      if (x !== y) return false;
    }
    return true;
  }

  function withinConflictWindow(a, b) {
    return Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= 1000;
  }

  /**
   * 双向合并分析。local/remote 为通讯录数组。
   * 返回 { applyToLocal, applyToRemote, conflicts, summary }
   */
  function merge(local, remote, localTombstones, remoteTombstones) {
    const L = buildIndex(local);
    const R = buildIndex(remote);
    const LT = normalizeTombstones(localTombstones);
    const RT = normalizeTombstones(remoteTombstones);
    const applyToLocal = [];
    const applyToRemote = [];
    const conflicts = [];
    const summary = { add: 0, update: 0, remove: 0, conflict: 0, unchanged: 0 };

    const allIds = new Set([...L.keys(), ...R.keys(), ...LT.keys(), ...RT.keys()]);
    for (const id of allIds) {
      const l = L.get(id);
      const r = R.get(id);
      const lt = LT.get(id);
      const rt = RT.get(id);

      if (!l && !r) continue;

      if (!l) {
        // 仅远端有：若本地删除墓碑更新，则要求远端删除；否则补到本地
        if (lt && lt > r.updatedAt) {
          applyToRemote.push({ action: 'delete', id: id, contact: r });
          summary.remove++;
        } else if (!r.deleted) {
          applyToLocal.push({ action: 'upsert', contact: r });
          summary.add++;
        }
        continue;
      }
      if (!r) {
        if (rt && rt > l.updatedAt) {
          applyToLocal.push({ action: 'delete', id: id, contact: l });
          summary.remove++;
        } else if (!l.deleted) {
          applyToRemote.push({ action: 'upsert', contact: l });
          summary.add++;
        }
        continue;
      }

      if (sameFields(l, r)) { summary.unchanged++; continue; }

      if (withinConflictWindow(l.updatedAt, r.updatedAt)) {
        conflicts.push({ id: id, local: l, remote: r });
        summary.conflict++;
        continue;
      }

      const localWins = l.updatedAt > r.updatedAt;
      const winner = localWins ? l : r;
      const loser = localWins ? r : l;
      const target = localWins ? applyToRemote : applyToLocal;
      target.push(winner.deleted
        ? { action: 'delete', id: id, contact: winner }
        : { action: 'upsert', contact: winner });
      if (winner.deleted && loser.deleted === false) summary.remove++;
      else summary.update++;
      // 避免 loser 变量被优化掉的语义提示
      void loser;
    }

    return { applyToLocal: applyToLocal, applyToRemote: applyToRemote, conflicts: conflicts, summary: summary };
  }

  function applyActions(list, actions) {
    const map = keyOf(list);
    for (const a of actions || []) {
      if (a.action === 'delete') map.delete(a.id || a.contact.id);
      else if (a.action === 'upsert') map.set(a.contact.id, canonical(a.contact));
    }
    return [...map.values()].sort(function (x, y) { return x.name.localeCompare(y.name); });
  }

  // ---------------------------------------------------------------- 端到端加密
  // 三端统一：AES-256-GCM，密文 = base64( IV(12) || 密文 || tag(16) )
  // 鸿蒙端 cryptoFramework 的 GCM 输出有两种形态（tag 内嵌或独立 authTag），
  // 已在 Crypto.ets 中做兼容处理，保证与 Web Crypto 的字节布局一致。

  async function deriveKey(room, secret) {
    const material = await crypto.subtle.importKey(
      'raw', utf8(secret), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: utf8(SALT_PREFIX + room), iterations: PBKDF2_ROUNDS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptJSON(key, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = utf8(JSON.stringify(obj));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, data));
    // Web Crypto 输出已是 密文||tag(16)，与鸿蒙端布局一致
    const all = new Uint8Array(iv.length + sealed.length);
    all.set(iv, 0);
    all.set(sealed, iv.length);
    return b64(all);
  }

  async function decryptJSON(key, payload) {
    const bytes = unb64(payload);
    if (bytes.length < 12 + 16) throw new Error('密文长度不足');
    const iv = bytes.slice(0, 12);
    const ct = bytes.slice(12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(plain));
  }

  function snapshot(contacts, device, seq, tombstones) {
    return {
      v: 1,
      type: 'snapshot',
      from: device,
      seq: seq || 0,
      sentAt: new Date().toISOString(),
      contacts: (contacts || []).map(canonical),
      tombstones: (tombstones || []).map(function (t) { return { id: t.id, updatedAt: normalizeTime(t.updatedAt) }; })
    };
  }

  function planMessage(plan, device, seq) {
    return {
      v: 1,
      type: 'plan',
      from: device,
      seq: seq || 0,
      sentAt: new Date().toISOString(),
      plan: plan
    };
  }

  // ---------------------------------------------------------------- 转发通道客户端

  class RelayClient {
    constructor(options) {
      this.url = options.url;
      this.room = String(options.room || '').toUpperCase();
      this.device = options.device;
      this.key = options.key;
      this.onPlain = options.onPlain || function () {};
      this.onStatus = options.onStatus || function () {};
      this.ws = null;
      this.peer = null;
      this.seq = 0;
      this.ready = false;
    }

    connect() {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(this.url);
        this.ws = ws;
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: 'join', room: this.room, device: this.device }));
        };
        ws.onmessage = async (e) => {
          let msg;
          try { msg = JSON.parse(e.data); } catch (_) { return; }
          if (msg.type === 'joined' || msg.type === 'peer-joined') {
            this.peer = (msg.peers || []).find(function (p) { return p !== this.device; }.bind(this))
              || (msg.device && msg.device !== this.device ? msg.device : this.peer);
            this.ready = !!this.peer;
            this.onStatus({ state: this.ready ? 'paired' : 'waiting', peer: this.peer });
            if (msg.type === 'joined' && this.ready) resolve(true);
            return;
          }
          if (msg.type === 'peer-left') {
            this.peer = null;
            this.ready = false;
            this.onStatus({ state: 'waiting', peer: null });
            return;
          }
          if (msg.type === 'error') {
            this.onStatus({ state: 'error', code: msg.code });
            reject(new Error('relay: ' + msg.code));
            return;
          }
          if (msg.type === 'deliver') {
            try {
              const plain = await decryptJSON(this.key, msg.payload);
              this.onPlain(plain, msg.from);
            } catch (err) {
              this.onStatus({ state: 'error', code: 'decrypt-failed' });
            }
          }
        };
        ws.onerror = () => reject(new Error('websocket error'));
        ws.onclose = () => {
          this.ready = false;
          this.onStatus({ state: 'offline' });
        };
        // 对端晚加入时，resolve 由 peer-joined 触发
        setTimeout(function () { resolve(false); }, 200);
      });
    }

    async sendPlain(obj) {
      if (!this.peer) throw new Error('peer-offline');
      const payload = await encryptJSON(this.key, obj);
      this.ws.send(JSON.stringify({
        type: 'relay', room: this.room, to: this.peer, payload: payload
      }));
      return payload;
    }

    close() {
      if (this.ws) this.ws.close();
    }
  }

  return {
    SALT_PREFIX: SALT_PREFIX,
    PBKDF2_ROUNDS: PBKDF2_ROUNDS,
    normalizePhone: normalizePhone,
    normalizeTime: normalizeTime,
    contactId: contactId,
    canonical: canonical,
    buildIndex: buildIndex,
    findDuplicates: findDuplicates,
    normalizeTombstones: normalizeTombstones,
    assessRisk: assessRisk,
    merge: merge,
    applyActions: applyActions,
    deriveKey: deriveKey,
    encryptJSON: encryptJSON,
    decryptJSON: decryptJSON,
    snapshot: snapshot,
    planMessage: planMessage,
    RelayClient: RelayClient
  };
});
