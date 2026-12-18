(function (root) {
  'use strict';

  /**
   * 原生通讯录适配器（Capacitor + @capacitor-community/contacts）
   * ----------------------------------------------------------------
   * 只在手机 App 内运行。浏览器演示端仍然使用 localStorage。
   * 注意：该插件没有 updateContact，更新通讯录要先删后建。
   * 本地映射表只存在手机本地（localStorage），不会上传到转发服务器。
   */

  var S = root.SyncCore;
  var META_KEY = 'e2e-native-contact-meta';
  var TOMB_KEY = 'e2e-native-tombstones';
  var BACKUP_KEY = 'e2e-native-last-backup';
  var LEGACY_TS = '2020-01-01T00:00:00.000Z';

  function meta() {
    try { return JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch (e) { return {}; }
  }
  function setMeta(id, value) {
    var m = meta();
    m[id] = value;
    localStorage.setItem(META_KEY, JSON.stringify(m));
  }
  function tombstones() {
    try { return JSON.parse(localStorage.getItem(TOMB_KEY) || '[]'); } catch (e) { return []; }
  }
  function addTombstone(id, updatedAt) {
    var list = tombstones().filter(function (t) { return t.id !== id; });
    list.push({ id: id, updatedAt: updatedAt || new Date().toISOString() });
    if (list.length > 2000) list = list.slice(-2000);
    localStorage.setItem(TOMB_KEY, JSON.stringify(list));
  }
  function removeTombstone(id) {
    localStorage.setItem(TOMB_KEY, JSON.stringify(tombstones().filter(function (t) { return t.id !== id; })));
  }
  function backup(contacts) {
    var payload = { at: new Date().toISOString(), contacts: contacts || [], tombstones: tombstones() };
    localStorage.setItem(BACKUP_KEY, JSON.stringify(payload));
    return payload.at;
  }

  function plugin() {
    var p = root.NativeContactsPlugin;
    if (!p) throw new Error('原生通讯录插件尚未就绪');
    return p;
  }

  function toInput(c) {
    var name = String(c.name || '').trim();
    var parts = name.split(/\s+/);
    var input = {
      name: { given: parts[0] || null, family: parts.length > 1 ? parts.slice(1).join(' ') : null, middle: null, prefix: null, suffix: null },
      organization: { company: c.org || null, jobTitle: null, department: null },
      phones: (c.phones || []).map(function (p, i) { return { type: 'mobile', label: null, isPrimary: i === 0, number: p }; }),
      emails: (c.emails || []).map(function (e, i) { return { type: 'other', label: null, isPrimary: i === 0, address: e }; }),
      urls: [],
      postalAddresses: [],
      note: c.note || null,
      birthday: null,
      image: null
    };
    return input;
  }

  // 读取本机原始通讯录（不做归并），用于重复联系人检查
  async function readRaw() {
    var p = plugin();
    var perm = await p.checkPermissions();
    if (perm.contacts !== 'granted' && perm.contacts !== 'limited') {
      perm = await p.requestPermissions();
      if (perm.contacts !== 'granted' && perm.contacts !== 'limited') throw new Error('通讯录权限被拒绝');
    }
    var res = await p.getContacts({
      projection: { name: true, phones: true, emails: true, organization: true, note: true, image: false, birthday: false, urls: false, postalAddresses: false }
    });
    var m = meta();
    var rawList = (res.contacts || []).map(function (raw) {
      var display = raw.name && raw.name.display;
      var name = display || [raw.name && raw.name.given, raw.name && raw.name.family].filter(Boolean).join(' ');
      var c = S.canonical({
        name: name,
        phones: (raw.phones || []).map(function (p) { return p.number; }).filter(Boolean),
        emails: (raw.emails || []).map(function (e) { return e.address; }).filter(Boolean),
        org: (raw.organization && raw.organization.company) || '',
        note: raw.note || '',
        updatedAt: (m[raw.contactId] && m[raw.contactId].updatedAt) || LEGACY_TS
      });
      c.nativeId = raw.contactId;
      if (!m[raw.contactId]) setMeta(raw.contactId, { id: c.id, updatedAt: LEGACY_TS });
      return c;
    });

    return rawList;
  }

  async function read() {
    var rawList = await readRaw();
    // 用多标识归并，避免同一手机号/邮箱在本机出现两条而被当成两个人
    var indexed = S.buildIndex(rawList);
    var out = [...indexed.values()].map(function (c) {
      var src = rawList.find(function (x) {
        return x.name === c.name && (x.phones || []).slice().sort().join('|') === (c.phones || []).slice().sort().join('|');
      }) || rawList.find(function (x) { return x.id === c.id; });
      c.nativeId = src && src.nativeId;
      return c;
    });

    // 自动发现「用户在手机通讯录里直接删除」的联系人，登记为删除墓碑
    var LAST_IDS_KEY = 'e2e-native-last-ids';
    var currentIds = out.map(function (c) { return c.id; });
    var lastIds = [];
    try { lastIds = JSON.parse(localStorage.getItem(LAST_IDS_KEY) || '[]'); } catch (e) { lastIds = []; }
    var now = new Date().toISOString();
    lastIds.forEach(function (id) {
      if (currentIds.indexOf(id) < 0) addTombstone(id, now);
    });
    localStorage.setItem(LAST_IDS_KEY, JSON.stringify(currentIds));

    return out;
  }

  async function create(c) {
    var res = await plugin().createContact({ contact: toInput(c) });
    setMeta(res.contactId, { id: c.id, updatedAt: c.updatedAt || new Date().toISOString() });
    removeTombstone(c.id);
    return res.contactId;
  }

  async function remove(c) {
    var nativeId = c.nativeId;
    if (!nativeId) {
      var m = meta();
      for (var k in m) { if (m[k] && m[k].id === c.id) { nativeId = k; break; } }
    }
    if (!nativeId) {
      // 再查一次本机通讯录，按规范化 id 定位
      var all = await read();
      var hit = all.find(function (x) { return x.id === c.id; });
      nativeId = hit && hit.nativeId;
    }
    if (!nativeId) return false;
    await plugin().deleteContact({ contactId: nativeId });
    var mm = meta();
    delete mm[nativeId];
    localStorage.setItem(META_KEY, JSON.stringify(mm));
    return true;
  }

  async function apply(actions) {
    // 应用任何变更前先在本地留一份完整备份（只存手机本地，不上传）
    var all = await read();
    backup(all);
    var done = { upsert: 0, delete: 0, failed: 0, backupAt: localStorage.getItem(BACKUP_KEY) ? JSON.parse(localStorage.getItem(BACKUP_KEY)).at : null };
    for (var i = 0; i < (actions || []).length; i++) {
      var a = actions[i];
      try {
        if (a.action === 'delete') {
          await remove(a.contact || { id: a.id });
          addTombstone(a.id || (a.contact && a.contact.id), new Date().toISOString());
          done.delete++;
        } else if (a.action === 'upsert') {
          var existing = all.find(function (x) { return x.id === a.contact.id; });
          if (existing) await remove(existing); // 插件无 update，只能删后建
          await create(a.contact);
          removeTombstone(a.contact.id);
          done.upsert++;
        }
      } catch (e) {
        done.failed++;
        console.error('apply failed', a, e);
      }
    }
    return done;
  }

  root.NativeContacts = {
    read: read, readRaw: readRaw, create: create, remove: remove, apply: apply,
    tombstones: tombstones, backup: backup, backupKey: BACKUP_KEY, tombKey: TOMB_KEY, metaKey: META_KEY
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
