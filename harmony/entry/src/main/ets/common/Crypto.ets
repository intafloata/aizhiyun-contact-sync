/**
 * 端到端加密 · 鸿蒙侧实现（ArkTS）
 * ---------------------------------------------------------------
 * 与 Android / iOS 完全一致：
 *   密钥 = PBKDF2-HMAC-SHA256(口令, salt=UTF8('aizhiyun-e2e-v1:'+房间号), 210000轮, 32字节)
 *   密文 = base64( IV(12) || AES-256-GCM 密文 || tag(16) )
 *
 * OpenHarmony 的 GCM 输出有两种形态（tag 内嵌在 data，或 tag 落在 authTag），
 * 这里两种都兼容，保证与 Web Crypto 的字节布局一致。
 */
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { util } from '@kit.ArkTS';

const SALT_PREFIX: string = 'aizhiyun-e2e-v1:';
const PBKDF2_ITERS: number = 210000;
const KEY_LEN: number = 32;
const IV_LEN: number = 12;
const TAG_LEN: number = 16;
const B64: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out: string = '';
  for (let i: number = 0; i < bytes.length; i += 3) {
    const b0: number = bytes[i];
    const b1: number = (i + 1 < bytes.length) ? bytes[i + 1] : 0;
    const b2: number = (i + 2 < bytes.length) ? bytes[i + 2] : 0;
    out += B64.charAt(b0 >> 2);
    out += B64.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    out += (i + 1 < bytes.length) ? B64.charAt(((b1 & 0x0f) << 2) | (b2 >> 6)) : '=';
    out += (i + 2 < bytes.length) ? B64.charAt(b2 & 0x3f) : '=';
  }
  return out;
}

export function base64ToBytes(text: string): Uint8Array {
  const clean: string = text.replace(/[^A-Za-z0-9+/=]/g, '');
  let len: number = clean.length;
  while (len > 0 && clean.charAt(len - 1) === '=') {
    len--;
  }
  const out: Uint8Array = new Uint8Array(Math.floor((len * 3) / 4));
  let p: number = 0;
  for (let i: number = 0; i < len; i += 4) {
    const c0: number = B64.indexOf(clean.charAt(i));
    const c1: number = B64.indexOf(clean.charAt(i + 1));
    const c2: number = (i + 2 < len) ? B64.indexOf(clean.charAt(i + 2)) : 0;
    const c3: number = (i + 3 < len) ? B64.indexOf(clean.charAt(i + 3)) : 0;
    if (p < out.length) {
      out[p++] = ((c0 << 2) | (c1 >> 4));
    }
    if (p < out.length && c2 >= 0) {
      out[p++] = (((c1 & 0x0f) << 4) | (c2 >> 2));
    }
    if (p < out.length && c3 >= 0) {
      out[p++] = (((c2 & 0x03) << 6) | c3);
    }
  }
  return out;
}

/** PBKDF2-HMAC-SHA256 派生 32 字节密钥 */
export async function deriveKey(room: string, secret: string): Promise<Uint8Array | null> {
  if (room.length === 0 || secret.length === 0) {
    return null;
  }
  try {
    const pwd: Uint8Array = new util.TextEncoder().encodeInto(secret);
    const salt: Uint8Array = new util.TextEncoder().encodeInto(SALT_PREFIX + room);
    const kdf = cryptoFramework.createKdf('PBKDF2|SHA256');
    const spec: cryptoFramework.PBKDF2Spec = {
      algName: 'PBKDF2|SHA256',
      password: pwd,
      salt: salt,
      iterations: PBKDF2_ITERS,
      keySize: KEY_LEN
    };
    const out = await kdf.generateSecret(spec);
    return new Uint8Array(out.data);
  } catch (e) {
    return null;
  }
}

function gcmParams(iv: Uint8Array, tag: Uint8Array): cryptoFramework.GcmParamsSpec {
  const ivBlob: cryptoFramework.DataBlob = { data: iv };
  const aadBlob: cryptoFramework.DataBlob = { data: new Uint8Array(0) };
  const tagBlob: cryptoFramework.DataBlob = { data: tag };
  const p: cryptoFramework.GcmParamsSpec = {
    iv: ivBlob,
    aad: aadBlob,
    authTag: tagBlob,
    algName: 'GcmParamsSpec'
  };
  return p;
}

/** 加密对象 -> base64(IV||密文||tag) */
export async function encryptJson(key: Uint8Array, obj: Object): Promise<string> {
  const iv: Uint8Array = cryptoFramework.createRandom().generateRandomSync(IV_LEN).data;
  const plain: Uint8Array = new util.TextEncoder().encodeInto(JSON.stringify(obj));
  const sym: cryptoFramework.SymKey = cryptoFramework.createSymKeyGenerator('AES256').convertKeySync({ data: key });
  const cipher = cryptoFramework.createCipher('AES256|GCM|NoPadding');
  const params: cryptoFramework.GcmParamsSpec = gcmParams(iv, new Uint8Array(TAG_LEN));
  cipher.initSync(cryptoFramework.CryptoMode.ENCRYPT_MODE, sym, params);
  const res = cipher.doFinalSync({ data: plain });
  const out: Uint8Array = res.data;
  if (out.length >= plain.length + TAG_LEN) {
    // 形态一：data 已经是 密文||tag
    const all: Uint8Array = new Uint8Array(iv.length + out.length);
    all.set(iv, 0);
    all.set(out, iv.length);
    return bytesToBase64(all);
  }
  // 形态二：tag 在 authTag 里，补到密文尾部
  const tail: Uint8Array = params.authTag.data;
  const all2: Uint8Array = new Uint8Array(iv.length + out.length + tail.length);
  all2.set(iv, 0);
  all2.set(out, iv.length);
  all2.set(tail, iv.length + out.length);
  return bytesToBase64(all2);
}

/** 解密 base64(IV||密文||tag)；失败返回 null */
export async function decryptJson(key: Uint8Array, payload: string): Promise<Record<string, Object> | null> {
  try {
    const raw: Uint8Array = base64ToBytes(payload);
    if (raw.length < IV_LEN + TAG_LEN + 1) {
      return null;
    }
    const iv: Uint8Array = raw.slice(0, IV_LEN);
    const body: Uint8Array = raw.slice(IV_LEN);
    const tag: Uint8Array = body.slice(body.length - TAG_LEN);
    const ct: Uint8Array = body.slice(0, body.length - TAG_LEN);
    const sym: cryptoFramework.SymKey = cryptoFramework.createSymKeyGenerator('AES256').convertKeySync({ data: key });
    const cipher = cryptoFramework.createCipher('AES256|GCM|NoPadding');
    const params: cryptoFramework.GcmParamsSpec = gcmParams(iv, tag);
    cipher.initSync(cryptoFramework.CryptoMode.DECRYPT_MODE, sym, params);
    const res = cipher.doFinalSync({ data: ct });
    const text: string = new util.TextDecoder('utf-8').decodeToString(res.data);
    return JSON.parse(text) as Record<string, Object>;
  } catch (e) {
    return null;
  }
}
