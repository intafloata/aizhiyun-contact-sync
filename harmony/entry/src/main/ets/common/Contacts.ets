/**
 * 系统通讯录读写（@kit.ContactsKit）
 * ---------------------------------------------------------------
 * HarmonyOS NEXT 的 Contacts Kit 模型：
 *   读取：contact.queryContacts() -> Contact[]
 *   写入：contact.addContact(contact) -> 新增 id
 *   删除：contact.deleteContact(key)
 *   更新：插件层同样采用「先删后建」（addContact/deleteContact 是唯一可用组合）
 *
 * 只同步五个字段：姓名、电话、邮箱、单位、备注；头像等其它字段不参与，避免重建时丢数据。
 */
import { contact } from '@kit.ContactsKit';
import { Contact } from './SyncCore.ets';

export class ContactsStore {
  /** 读取本机通讯录 */
  static async readAll(): Promise<Contact[]> {
    const list: contact.Contact[] = await contact.queryContacts();
    const out: Contact[] = [];
    list.forEach((raw: contact.Contact) => {
      const phones: string[] = [];
      const rawPhones: contact.PhoneNumber[] = raw.phoneNumbers ?? [];
      rawPhones.forEach((p: contact.PhoneNumber) => {
        if (p.phoneNumber && p.phoneNumber.length > 0) {
          phones.push(p.phoneNumber);
        }
      });
      const emails: string[] = [];
      const rawEmails: contact.Email[] = raw.emails ?? [];
      rawEmails.forEach((e: contact.Email) => {
        if (e.email && e.email.length > 0) {
          emails.push(e.email);
        }
      });
      let org: string = '';
      if (raw.organization && raw.organization.name) {
        org = raw.organization.name;
      }
      let note: string = '';
      if (raw.note && raw.note.noteContent) {
        note = raw.note.noteContent;
      }
      let name: string = '';
      if (raw.name && raw.name.fullName) {
        name = raw.name.fullName;
      }
      const item: Contact = {
        id: '',
        name: name,
        phones: phones,
        emails: emails,
        org: org,
        note: note,
        updatedAt: new Date().toISOString(),
        deleted: false
      };
      if (raw.key !== undefined) {
        item.nativeId = raw.key;
      }
      out.push(item);
    });
    return out;
  }

  /** 新建联系人，返回系统 contact key */
  static async create(c: Contact): Promise<string> {
    const nameObj: contact.Name = { fullName: c.name };
    const phoneList: contact.PhoneNumber[] = (c.phones || []).map((p: string) => {
      const item: contact.PhoneNumber = { phoneNumber: p };
      return item;
    });
    const emailList: contact.Email[] = (c.emails || []).map((e: string) => {
      const item: contact.Email = { email: e };
      return item;
    });
    const noteObj: contact.Note = { noteContent: c.note ?? '' };
    const orgObj: contact.Organization = { name: c.org ?? '' };
    const target: contact.Contact = {
      name: nameObj,
      phoneNumbers: phoneList,
      emails: emailList,
      note: noteObj,
      organization: orgObj
    };
    await contact.addContact(target);
    const all: Contact[] = await ContactsStore.readAll();
    const hit: Contact | undefined = all.find((x: Contact) => x.name === c.name && x.phones.length === (c.phones || []).length);
    return hit !== undefined && hit.nativeId !== undefined ? hit.nativeId : '';
  }

  /** 删除联系人（按 key） */
  static async remove(c: Contact): Promise<boolean> {
    if (c.nativeId === undefined || c.nativeId.length === 0) {
      return false;
    }
    try {
      await contact.deleteContact(c.nativeId);
      return true;
    } catch (e) {
      console.error('delete contact failed: ' + String(e));
      return false;
    }
  }
}
