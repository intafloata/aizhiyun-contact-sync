/**
 * 32 位 FNV-1a 哈希（与 client/core.js 的 hash32 完全一致）
 * 用于「姓名 + 单位」推导身份，作为手机号/邮箱之外的兜底标识
 */
export function hash32(s: string): string {
  let h: number = 2166136261;
  for (let i: number = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hex: string = (h >>> 0).toString(16);
  let out: string = '';
  for (let i: number = hex.length; i < 8; i++) {
    out += '0';
  }
  return out + hex;
}
