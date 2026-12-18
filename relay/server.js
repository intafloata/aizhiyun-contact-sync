#!/usr/bin/env node
'use strict';

/**
 * 端到端加密通讯录同步 · 密文转发服务器（零依赖）
 * ----------------------------------------------------------------
 * 设计原则：
 *  1. 服务器只认识「房间号」和「设备号」，不认识联系人。
 *  2. 收到的 payload 是不透明密文（base64 字符串），服务器不解析、不存盘、
 *     不写日志、不保留离线消息。
 *  3. 房间仅在当前有连接时存在；两端断开后房间即刻销毁。
 *  4. 解密密钥由两台手机上的 App 用「房间号 + 共享口令」自行派生，
 *     服务器永远拿不到，也无法解密。
 *
 * 协议（WebSocket，路径 /ws）：
 *   客户端 -> 服务器  {type:'join', room, device}
 *   服务器 -> 客户端  {type:'joined', room, peers:[...]}
 *   服务器 -> 两端    {type:'peer-joined'|'peer-left', device}
 *   客户端 -> 服务器  {type:'relay', room, to, payload:<base64 密文>}
 *   服务器 -> 对端    {type:'deliver', from, payload:<base64 密文>}
 *   服务器 -> 发送端  {type:'error', code:'peer-offline'|'room-full'|...}
 *
 * 启动：node server.js     环境变量 PORT / HOST / MAX_PAYLOAD_KB
 */

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PAYLOAD = Number(process.env.MAX_PAYLOAD_KB || 512) * 1024;
const MAX_ROOMS = Number(process.env.MAX_ROOMS || 1000);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ROOM_RE = /^[A-Z0-9]{6}$/;

// ---------------------------------------------------------------- WebSocket 最小实现

class WS {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.fragmentBytes = 0;
    this.alive = true;
    this.room = null;
    this.device = null;
    this.onMessage = null;
    this.onClose = null;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const b = this.buffer;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (b.length < offset + 2) return;
        len = b.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (b.length < offset + 8) return;
        const big = b.readBigUInt64BE(offset);
        if (big > BigInt(MAX_PAYLOAD * 2)) { this.close(); return; }
        len = Number(big);
        offset += 8;
      }
      if (len > MAX_PAYLOAD * 2) { this.close(); return; }

      // RFC 6455：客户端发给服务器的帧必须掩码
      if (!masked) { this.close(); return; }
      if (b.length < offset + 4) return;
      const mask = b.slice(offset, offset + 4);
      offset += 4;
      if (b.length < offset + len) return;

      const payload = Buffer.from(b.slice(offset, offset + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.buffer = b.slice(offset + len);

      // 控制帧不允许分片
      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { this._send(Buffer.alloc(0), 0xa); continue; }
      if (opcode === 0xa) continue;

      // 文本帧分片拼接（防止某些 WebSocket 库把较大的 JSON 拆帧）
      if (opcode === 0x1) {
        if (this.fragments.length) { this.close(); return; }
        this.fragmentOpcode = 0x1;
        this.fragmentBytes = payload.length;
        this.fragments.push(payload);
      } else if (opcode === 0x0) {
        if (this.fragmentOpcode !== 0x1) { this.close(); return; }
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_PAYLOAD * 2) { this.close(); return; }
        this.fragments.push(payload);
      } else {
        this.close(); return;
      }
      if (!fin) continue;

      const text = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      this.fragmentOpcode = null;
      this.fragmentBytes = 0;
      let msg;
      try { msg = JSON.parse(text); } catch (_) { continue; }
      if (this.onMessage) this.onMessage(msg);
    }
  }

  _send(payload, opcode) {
    if (!this.alive) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len <= 65535) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    try { this.socket.write(Buffer.concat([header, payload])); } catch (_) { this.close(); }
  }

  send(obj) {
    this._send(Buffer.from(JSON.stringify(obj), 'utf8'), 0x1);
  }

  close() {
    if (!this.alive) return;
    this.alive = false;
    try { this.socket.end(); } catch (_) { /* ignore */ }
    if (this.onClose) this.onClose();
  }
}

// ---------------------------------------------------------------- 房间（只存连接，不存数据）

/** room -> Map<device, WS> */
const rooms = new Map();

function broadcastPeers(room, device, type) {
  const members = rooms.get(room);
  if (!members) return;
  for (const [id, ws] of members) {
    if (id !== device) ws.send({ type, device });
  }
}

function handle(ws, msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'join') {
    const room = String(msg.room || '').toUpperCase();
    const device = String(msg.device || '').slice(0, 64);
    if (!ROOM_RE.test(room) || !device) { ws.send({ type: 'error', code: 'bad-request' }); return; }

    // 同一连接改房间时，先从旧房间移除，避免留下幽灵成员
    if (ws.room && ws.device) {
      const old = rooms.get(ws.room);
      if (old && old.get(ws.device) === ws) {
        old.delete(ws.device);
        broadcastPeers(ws.room, ws.device, 'peer-left');
        if (old.size === 0) rooms.delete(ws.room);
      }
      ws.room = null;
      ws.device = null;
    }

    let members = rooms.get(room);
    if (!members) {
      if (rooms.size >= MAX_ROOMS) { ws.send({ type: 'error', code: 'too-many-rooms' }); return; }
      members = new Map();
      rooms.set(room, members);
    }
    if (!members.has(device) && members.size >= 2) { ws.send({ type: 'error', code: 'room-full' }); return; }
    const wasEmpty = members.size === 0;
    members.set(device, ws);
    ws.room = room;
    ws.device = device;
    ws.send({ type: 'joined', room, peers: [...members.keys()] });
    if (!wasEmpty) broadcastPeers(room, device, 'peer-joined');
    return;
  }

  if (msg.type === 'relay') {
    if (!ws.room || !ws.device) { ws.send({ type: 'error', code: 'not-joined' }); return; }
    const room = String(msg.room || '').toUpperCase();
    if (room !== ws.room) { ws.send({ type: 'error', code: 'bad-room' }); return; }
    const payload = msg.payload;
    if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD || !/^[A-Za-z0-9+/=_-]+$/.test(payload)) {
      ws.send({ type: 'error', code: 'bad-payload' });
      return;
    }
    const members = rooms.get(room);
    const target = members && members.get(String(msg.to || ''));
    if (!target || target === ws || !target.alive) {
      ws.send({ type: 'error', code: 'peer-offline' });
      return;
    }
    // 只做透传：payload 是客户端加密后的 base64，服务器不解析其内容
    target.send({ type: 'deliver', from: ws.device, payload });
    return;
  }

  if (msg.type === 'ping') {
    ws.send({ type: 'pong', t: msg.t });
    return;
  }

  ws.send({ type: 'error', code: 'unknown-type' });
}

function onClose(ws) {
  if (!ws.room || !ws.device) return;
  const members = rooms.get(ws.room);
  if (!members) return;
  // 关键修复：同一 deviceId 重连时，旧连接关闭不能把新连接从房间删掉
  if (members.get(ws.device) !== ws) return;
  members.delete(ws.device);
  broadcastPeers(ws.room, ws.device, 'peer-left');
  if (members.size === 0) rooms.delete(ws.room);
}

// ---------------------------------------------------------------- HTTP + 升级

const server = http.createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('E2E contact relay. WebSocket endpoint: /ws\n');
});

server.on('upgrade', (req, socket, head) => {
  const path = (req.url || '').split('?')[0];
  if (path !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');

  const ws = new WS(socket);
  ws.onMessage = (m) => handle(ws, m);
  ws.onClose = () => onClose(ws);
  if (head && head.length) ws._onData(head);
});

server.listen(PORT, HOST, () => {
  console.log('==================================================');
  console.log(' 通讯录同步 · 密文转发服务器已启动');
  console.log(' WebSocket : ws://localhost:' + PORT + '/ws');
  console.log(' 健康检查  : http://localhost:' + PORT + '/healthz');
  console.log(' 数据策略  : 只转发密文；不解析、不存盘、不留离线消息');
  console.log('==================================================');
});
