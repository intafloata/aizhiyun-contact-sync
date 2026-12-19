/**
 * 密文转发通道客户端（@kit.NetworkKit webSocket）
 * ---------------------------------------------------------------
 * 协议与 relay/server.js 完全一致：
 *   -> {type:'join', room, device}
 *   <- {type:'joined', room, peers}
 *   -> {type:'relay', room, to, payload:base64密文}
 *   <- {type:'deliver', from, payload:base64密文}
 * 服务器只透传 payload，不解析内容。
 */
import { webSocket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';

export class RelayHandler {
  onOpen: () => void;
  onClose: () => void;
  onError: (msg: string) => void;
  onDeliver: (from: string, payload: string) => void;

  constructor(onOpen: () => void, onClose: () => void, onError: (msg: string) => void, onDeliver: (from: string, payload: string) => void) {
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onError = onError;
    this.onDeliver = onDeliver;
  }
}

export class RelayClient {
  private ws: webSocket.WebSocket = webSocket.createWebSocket();
  private handler: RelayHandler | null = null;
  private closedByUs: boolean = false;

  connect(url: string, handler: RelayHandler): void {
    this.handler = handler;
    this.closedByUs = false;
    this.ws = webSocket.createWebSocket();
    this.ws.on('open', () => {
      if (this.handler !== null) {
        this.handler.onOpen();
      }
    });
    this.ws.on('message', (err: Error, value: string | ArrayBuffer) => {
      if (err !== null && err !== undefined) {
        return;
      }
      let raw: string = '';
      if (typeof value === 'string') {
        raw = value;
      } else if (value instanceof ArrayBuffer) {
        raw = new util.TextDecoder('utf-8').decodeToString(new Uint8Array(value));
      }
      if (raw.length === 0) {
        return;
      }
      try {
        const obj: Record<string, Object> = JSON.parse(raw) as Record<string, Object>;
        const type: string = String(obj['type'] ?? '');
        if (type === 'deliver') {
          const from: string = String(obj['from'] ?? '');
          const payload: string = String(obj['payload'] ?? '');
          if (this.handler !== null) {
            this.handler.onDeliver(from, payload);
          }
        } else if (type === 'error') {
          if (this.handler !== null) {
            this.handler.onError(String(obj['code'] ?? 'error'));
          }
        }
      } catch (e) {
        // 非 JSON 忽略
      }
    });
    this.ws.on('close', () => {
      if (this.handler !== null && !this.closedByUs) {
        this.handler.onClose();
      }
    });
    this.ws.on('error', (err: Error) => {
      if (this.handler !== null && !this.closedByUs) {
        this.handler.onError(err && err.message ? err.message : 'ws error');
      }
    });
    this.ws.connect(url, (err: Error) => {
      if (err !== null && err !== undefined && this.handler !== null) {
        this.handler.onError('连接失败：' + (err.message ? err.message : String(err)));
      }
    });
  }

  send(json: string): void {
    try {
      this.ws.send(json);
    } catch (e) {
      // 发送失败由 close/error 兜底
    }
  }

  close(): void {
    this.closedByUs = true;
    try {
      this.ws.close();
    } catch (e) {
      // 忽略
    }
  }
}
