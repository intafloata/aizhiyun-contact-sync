/**
 * 爱智运通讯录同步 · 鸿蒙主界面
 * 配对 → 同步 → 先看变更摘要，确认后再写入手机通讯录
 */
import { promptAction } from '@kit.ArkUI';
import { Contact, MergeResult, PlanAction, SnapshotMsg, Tombstone, applyActions, findDuplicates, makeSnapshot, merge } from '../common/SyncCore.ets';
import { ContactsStore } from '../common/Contacts.ets';
import { RelayClient, RelayHandler } from '../common/Relay.ets';
import { decryptJson, deriveKey, encryptJson } from '../common/Crypto.ets';

/** 转发通道帧结构 */
interface JoinFrame {
  type: string;
  room: string;
  device: string;
}

interface RelayFrame {
  type: string;
  room: string;
  to: string;
  payload: string;
}

const DEFAULT_SERVER: string = 'wss://aimachines.com.cn/csync/ws';
const DEFAULT_ROOM: string = 'ABC123';

@Entry
@Component
struct Index {
  @State server: string = DEFAULT_SERVER;
  @State room: string = DEFAULT_ROOM;
  @State secret: string = '';
  @State status: string = '未连接';
  @State logText: string = '';
  @State contacts: Contact[] = [];
  @State planText: string = '尚未同步。';
  @State dupText: string = '尚未检查重复联系人。';
  @State peer: string = '';
  @State device: string = 'HarmonyOS';

  private relay: RelayClient = new RelayClient();
  private sessionKey: Uint8Array | null = null;
  private tombs: Tombstone[] = [];
  private pending: MergeResult | null = null;

  private logs(msg: string): void {
    this.logText = msg + '\n' + this.logText;
  }

  private async ensureKey(): Promise<boolean> {
    if (this.sessionKey !== null) {
      return true;
    }
    const k: Uint8Array | null = await deriveKey(this.room, this.secret);
    if (k === null) {
      promptAction.showToast({ message: '密钥派生失败' });
      return false;
    }
    this.sessionKey = k;
    return true;
  }

  private async onDeliver(from: string, payload: string): Promise<void> {
    if (this.sessionKey === null) {
      return;
    }
    const plain: Record<string, Object> | null = await decryptJson(this.sessionKey, payload);
    if (plain === null) {
      this.logs('收到密文但解密/校验失败，已丢弃');
      return;
    }
    const type: string = String(plain['type'] ?? '');
    if (type !== 'snapshot') {
      return;
    }
    const remote: Contact[] = (plain['contacts'] as Contact[]) ?? [];
    const remoteTombs: Tombstone[] = (plain['tombstones'] as Tombstone[]) ?? [];
    const result: MergeResult = merge(this.contacts, remote, this.tombs, remoteTombs);
    this.pending = result;
    const s = result.summary;
    this.planText = `将新增 ${s.add} · 更新 ${s.update} · 删除本机 ${s.remove} · 无变化 ${s.unchanged} · 冲突 ${s.conflict}` +
      (result.conflicts.length > 0 ? '\n存在冲突，请在下方逐条选择保留哪一版。' : '');
    this.logs('收到对端快照，分析完成，等待确认');
  }

  private async connect(): Promise<void> {
    if (this.secret.length === 0) {
      promptAction.showToast({ message: '请先填写共享口令' });
      return;
    }
    if (!await this.ensureKey()) {
      return;
    }
    this.status = '连接中…';
    const handler: RelayHandler = new RelayHandler(
      () => {
        this.status = '已连接，等待对端';
        const join: JoinFrame = {
          type: 'join',
          room: this.room.toUpperCase(),
          device: this.device
        };
        this.relay.send(JSON.stringify(join));
      },
      () => {
        this.status = '连接已断开';
      },
      (msg: string) => {
        this.status = '错误：' + msg;
        this.logs('通道错误：' + msg);
      },
      (from: string, payload: string) => {
        this.onDeliver(from, payload);
      }
    );
    this.relay.connect(this.server, handler);
  }

  private async sync(): Promise<void> {
    if (this.sessionKey === null || this.peer.length === 0) {
      promptAction.showToast({ message: '请先与对端配对' });
      return;
    }
    this.contacts = await ContactsStore.readAll();
    const snap: SnapshotMsg = makeSnapshot(this.contacts, this.device, 1, this.tombs);
    const cipher: string = await encryptJson(this.sessionKey, snap);
    const frame: RelayFrame = {
      type: 'relay',
      room: this.room.toUpperCase(),
      to: this.peer,
      payload: cipher
    };
    this.relay.send(JSON.stringify(frame));
    this.logs('已发送本机快照（服务器只见密文）');
  }

  private async applyPlan(): Promise<void> {
    if (this.pending === null) {
      promptAction.showToast({ message: '没有待应用的变更' });
      return;
    }
    const risk: number = this.pending.applyToLocal.filter((a: PlanAction) => a.action === 'delete').length;
    if (risk > 0) {
      const res = await promptAction.showDialog({
        title: '确认删除',
        message: `将删除本机 ${risk} 个联系人，确定继续吗？`
      });
      if (res.index !== 0) {
        return;
      }
    }
    for (const action of this.pending.applyToLocal) {
      if (action.action === 'delete') {
        await ContactsStore.remove(action.contact);
        this.tombs.push({ id: action.contact.id, updatedAt: new Date().toISOString() });
      } else {
        const exist: Contact | undefined = this.contacts.find((c: Contact) => c.id === action.contact.id);
        if (exist === undefined) {
          await ContactsStore.create(action.contact);
        } else {
          await ContactsStore.remove(exist);
          await ContactsStore.create(action.contact);
        }
      }
    }
    this.contacts = await ContactsStore.readAll();
    this.planText = '已应用。';
    this.pending = null;
    this.logs('变更已写入手机通讯录');
    promptAction.showToast({ message: '已应用' });
  }

  private async resolveConflict(index: number, keepLocal: boolean): Promise<void> {
    if (this.pending === null) {
      return;
    }
    const pair: Contact[] = this.pending.conflicts[index];
    const chosen: Contact = keepLocal ? pair[0] : pair[1];
    chosen.updatedAt = new Date().toISOString();
    this.contacts = applyActions(this.contacts, [{ action: 'upsert', contact: chosen }]);
    this.pending.conflicts.splice(index, 1);
    this.logs('冲突已选择：' + (keepLocal ? '保留本机' : '保留对端') + '版本');
  }

  private async checkDuplicates(): Promise<void> {
    const all: Contact[] = await ContactsStore.readAll();
    const groups: Contact[][] = findDuplicates(all);
    if (groups.length === 0) {
      this.dupText = '未发现重复联系人。';
      return;
    }
    let text: string = `发现 ${groups.length} 组重复：\n`;
    groups.forEach((g: Contact[], gi: number) => {
      text += `第 ${gi + 1} 组：` + g.map((c: Contact) => c.name + '(' + (c.phones || []).join(',') + ')').join(' / ') + '\n';
    });
    this.dupText = text;
  }

  build() {
    Column({ space: 10 }) {
      Text('爱智运通讯录同步')
        .fontSize(22).fontWeight(FontWeight.Bold).width('100%')
      Text('端到端加密 · 服务器只转发密文')
        .fontSize(12).fontColor('#667085').width('100%')

      TextInput({ text: this.server, placeholder: '转发服务器 ws 地址' })
        .onChange((v: string) => { this.server = v; })
      TextInput({ text: this.room, placeholder: '房间号（6 位大写字母/数字）' })
        .onChange((v: string) => { this.room = v.toUpperCase(); })
      TextInput({ text: this.secret, placeholder: '共享口令（两端一致）' })
        .type(InputType.Password)
        .onChange((v: string) => { this.secret = v; })

      Row({ space: 10 }) {
        Button('连接配对').onClick(() => { this.connect(); })
        Button('立即同步').onClick(() => { this.sync(); })
        Button('检查重复').onClick(() => { this.checkDuplicates(); })
      }.width('100%')

      Text(this.status).fontSize(13).fontColor('#0b7357').width('100%')
      Text(this.planText).fontSize(13).width('100%')
      Text(this.dupText).fontSize(13).width('100%')

      if (this.pending !== null && this.pending.conflicts.length > 0) {
        ForEach(this.pending.conflicts, (pair: Contact[], index: number) => {
          Row({ space: 6 }) {
            Text(`冲突：${pair[0].name}`).fontSize(12).width('45%')
            Button('留本机').fontSize(11).onClick(() => { this.resolveConflict(index, true); })
            Button('留对端').fontSize(11).onClick(() => { this.resolveConflict(index, false); })
          }.width('100%')
        }, (pair: Contact[], index: number) => index.toString())
      }

      Button('确认应用变更').onClick(() => { this.applyPlan(); })
        .enabled(this.pending !== null).width('100%')

      Text('本机通讯录：' + this.contacts.length + ' 人').fontSize(13).width('100%')

      Scroll() {
        Column({ space: 4 }) {
          ForEach(this.contacts, (c: Contact) => {
            Column({ space: 2 }) {
              Text(c.name).fontSize(14).fontWeight(FontWeight.Medium)
              Text((c.phones || []).join(', ') + '  ' + (c.org || '')).fontSize(12).fontColor('#667085')
            }.width('100%').alignItems(HorizontalAlign.Start)
          }, (c: Contact) => c.id)
        }.width('100%')
      }.layoutWeight(1).width('100%')

      Text(this.logText).fontSize(11).fontColor('#8a94a6').width('100%').maxLines(6)
    }
    .padding(16)
    .width('100%').height('100%')
    .backgroundColor('#f4f6f8')
  }
}
