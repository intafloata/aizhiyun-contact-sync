/**
 * 通讯录规范化与双向合并（与 client/core.js 逻辑严格一致）
 * ---------------------------------------------------------------
 * 身份：规范化手机号优先 → 邮箱 → 姓名+单位哈希
 * 合并：仅一侧存在→补到另一侧；字段不同→updatedAt 较新者胜；
 *       时间相同(±1s)→记为冲突交人工；删除按墓碑时间戳参与比较
 */
import { hash32 } from './Hash.ets';

export interface Contact {
  id: string;
  name: string;
  phones: string[];
  emails: string[];
  org: string;
  note: string;
  updatedAt: string;
  deleted: boolean;
  nativeId?: string;
}

export interface Tombstone {
  id: string;
  updatedAt: string;
}

export interface PlanAction {
  action: string; // upsert | delete
  id?: string;
  contact: Contact;
}

export interface MergeSummary {
  add: number;
  update: number;
  remove: number;
  conflict: number;
  unchanged: number;
}

export interface MergeResult {
  applyToLocal: PlanAction[];
  applyToRemote: PlanAction[];
  conflicts: Contact[][];
  summary: MergeSummary;
}

/** 快照消息（加密前的明文结构） */
export class SnapshotMsg {
  v: number;
  type: string;
  from: string;
  seq: number;
  sentAt: string;
  contacts: Contact[];
  tombstones: Tombstone[];

  constructor(v: number, type: string, from: string, seq: number, sentAt: string, contacts: Contact[], tombstones: Tombstone[]) {
    this.v = v;
    this.type = type;
    this.from = from;
    this.seq = seq;
    this.sentAt = sentAt;
    this.contacts = contacts;
    this.tombstones = tombstones;
  }
}

export function normalizePhone(value: string): string {
  let s: string = (value == null ? '' : value).replace(/[^\d]/g, '');
  if (s.startsWith('0086')) {
    s = s.slice(4);
  } else if (s.startsWith('86') && s.length > 11) {
    s = s.slice(2);
  }
  while (s.length > 11 && s.startsWith('0')) {
    s = s.slice(1);
  }
  return s;
}

export function normalizeTime(value: string): string {
  if (!value) {
    return new Date().toISOString();
  }
  const d: Date = new Date(value);
  if (isNaN(d.getTime())) {
    return new Date(0).toISOString();
  }
  return d.toISOString();
}

export function contactId(c: Contact): string {
  const phones: string[] = (c.phones || []).map(normalizePhone).filter((p: string) => p.length > 0);
  if (phones.length > 0) {
    return 'p:' + phones[0];
  }
  const emails: string[] = (c.emails || []).map((e: string) => e.trim().toLowerCase()).filter((e: string) => e.length > 0);
  if (emails.length > 0) {
    return 'e:' + emails[0];
  }
  return 'n:' + hash32((c.name || '') + '|' + (c.org || ''));
}

export function canonical(c: Contact): Contact {
  const phones: string[] = (c.phones || []).map(normalizePhone).filter((p: string) => p.length > 0);
  const emails: string[] = (c.emails || []).map((e: string) => e.trim().toLowerCase()).filter((e: string) => e.length > 0);
  const out: Contact = {
    id: (c.id && c.id.length > 0) ? c.id : contactId(c),
    name: (c.name || '').trim(),
    phones: phones,
    emails: emails,
    org: (c.org || '').trim(),
    note: (c.note || '').trim(),
    updatedAt: normalizeTime(c.updatedAt),
    deleted: c.deleted === true
  };
  if (c.nativeId !== undefined) {
    out.nativeId = c.nativeId;
  }
  return out;
}

function aliasesOf(c: Contact): string[] {
  const out: string[] = [];
  (c.phones || []).forEach((p: string) => out.push('p:' + p));
  (c.emails || []).forEach((e: string) => out.push('e:' + e.toLowerCase()));
  out.push('n:' + hash32((c.name || '') + '|' + (c.org || '')));
  return out;
}

/** 多标识归并：任一手机号/邮箱/姓名+单位命中即视为同一人 */
export function buildIndex(list: Contact[]): Map<string, Contact> {
  const map: Map<string, Contact> = new Map();
  const aliases: Map<string, string> = new Map();
  (list || []).forEach((raw: Contact) => {
    const c: Contact = canonical(raw);
    const aliasList: string[] = aliasesOf(c);
    let id: string = (c.id && /^(p:|e:|n:)/.test(c.id)) ? c.id : aliasList[0];
    for (const a of aliasList) {
      if (aliases.has(a)) {
        id = aliases.get(a) as string;
        break;
      }
    }
    c.id = id;
    const prev: Contact | undefined = map.get(id);
    if (prev === undefined || c.updatedAt > prev.updatedAt) {
      map.set(id, c);
    }
    aliasList.forEach((a: string) => aliases.set(a, id));
  });
  return map;
}

function sameFields(a: Contact, b: Contact): boolean {
  if (a.name !== b.name || a.org !== b.org || a.note !== b.note || a.deleted !== b.deleted) {
    return false;
  }
  const ap: string[] = (a.phones || []).slice().sort();
  const bp: string[] = (b.phones || []).slice().sort();
  const ae: string[] = (a.emails || []).slice().sort();
  const be: string[] = (b.emails || []).slice().sort();
  if (ap.length !== bp.length || ae.length !== be.length) {
    return false;
  }
  return ap.join('|') === bp.join('|') && ae.join('|') === be.join('|');
}

function withinWindow(a: string, b: string): boolean {
  return Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= 1000;
}

export function normalizeTombstones(list: Tombstone[]): Map<string, string> {
  const m: Map<string, string> = new Map();
  (list || []).forEach((t: Tombstone) => {
    if (!t) {
      return;
    }
    const ts: string = normalizeTime(t.updatedAt);
    const prev: string | undefined = m.get(t.id);
    if (prev === undefined || ts > prev) {
      m.set(t.id, ts);
    }
  });
  return m;
}

export function merge(local: Contact[], remote: Contact[], localTombs: Tombstone[], remoteTombs: Tombstone[]): MergeResult {
  const L: Map<string, Contact> = buildIndex(local);
  const R: Map<string, Contact> = buildIndex(remote);
  const LT: Map<string, string> = normalizeTombstones(localTombs);
  const RT: Map<string, string> = normalizeTombstones(remoteTombs);
  const applyToLocal: PlanAction[] = [];
  const applyToRemote: PlanAction[] = [];
  const conflicts: Contact[][] = [];
  const summary: MergeSummary = { add: 0, update: 0, remove: 0, conflict: 0, unchanged: 0 };

  const ids: Set<string> = new Set<string>();
  L.forEach((_v: Contact, k: string) => ids.add(k));
  R.forEach((_v: Contact, k: string) => ids.add(k));
  LT.forEach((_v: string, k: string) => ids.add(k));
  RT.forEach((_v: string, k: string) => ids.add(k));

  ids.forEach((id: string) => {
    const l: Contact | undefined = L.get(id);
    const r: Contact | undefined = R.get(id);
    const lt: string | undefined = LT.get(id);
    const rt: string | undefined = RT.get(id);

    if (l === undefined && r === undefined) {
      return;
    }
    if (l === undefined && r !== undefined) {
      if (lt !== undefined && lt > r.updatedAt) {
        applyToRemote.push({ action: 'delete', id: id, contact: r });
        summary.remove++;
      } else if (!r.deleted) {
        applyToLocal.push({ action: 'upsert', contact: r });
        summary.add++;
      }
      return;
    }
    if (r === undefined && l !== undefined) {
      if (rt !== undefined && rt > l.updatedAt) {
        applyToLocal.push({ action: 'delete', id: id, contact: l });
        summary.remove++;
      } else if (!l.deleted) {
        applyToRemote.push({ action: 'upsert', contact: l });
        summary.add++;
      }
      return;
    }
    if (l === undefined || r === undefined) {
      return;
    }
    if (sameFields(l, r)) {
      summary.unchanged++;
      return;
    }
    if (withinWindow(l.updatedAt, r.updatedAt)) {
      conflicts.push([l, r]);
      summary.conflict++;
      return;
    }
    const localWins: boolean = l.updatedAt > r.updatedAt;
    const winner: Contact = localWins ? l : r;
    const loser: Contact = localWins ? r : l;
    const target: PlanAction[] = localWins ? applyToRemote : applyToLocal;
    if (winner.deleted) {
      target.push({ action: 'delete', id: id, contact: winner });
    } else {
      target.push({ action: 'upsert', contact: winner });
    }
    if (winner.deleted && !loser.deleted) {
      summary.remove++;
    } else {
      summary.update++;
    }
  });

  return { applyToLocal: applyToLocal, applyToRemote: applyToRemote, conflicts: conflicts, summary: summary };
}

export function applyActions(list: Contact[], actions: PlanAction[]): Contact[] {
  const map: Map<string, Contact> = buildIndex(list);
  (actions || []).forEach((a: PlanAction) => {
    if (a.action === 'delete') {
      map.delete(a.id ? a.id : a.contact.id);
    } else {
      map.set(a.contact.id, canonical(a.contact));
    }
  });
  const out: Contact[] = [];
  map.forEach((v: Contact) => out.push(v));
  out.sort((x: Contact, y: Contact) => x.name.localeCompare(y.name));
  return out;
}

export function findDuplicates(list: Contact[]): Contact[][] {
  const groups: Contact[][] = [];
  const seen: Map<string, number> = new Map();
  (list || []).forEach((raw: Contact) => {
    const c: Contact = canonical(raw);
    const aliasList: string[] = aliasesOf(c);
    let gi: number = -1;
    for (const a of aliasList) {
      if (seen.has(a)) {
        gi = seen.get(a) as number;
        break;
      }
    }
    if (gi < 0) {
      groups.push([c]);
      gi = groups.length - 1;
    } else {
      const g: Contact[] = groups[gi];
      if (!g.some((x: Contact) => x.id === c.id)) {
        g.push(c);
      }
    }
    aliasList.forEach((a: string) => seen.set(a, gi));
  });
  return groups.filter((g: Contact[]) => g.length > 1);
}

export function makeSnapshot(contacts: Contact[], device: string, seq: number, tombs: Tombstone[]): SnapshotMsg {
  const list: Contact[] = (contacts || []).map((c: Contact) => canonical(c));
  const tlist: Tombstone[] = (tombs || []).map((t: Tombstone) => {
    const one: Tombstone = { id: t.id, updatedAt: normalizeTime(t.updatedAt) };
    return one;
  });
  return new SnapshotMsg(1, 'snapshot', device, seq, new Date().toISOString(), list, tlist);
}
