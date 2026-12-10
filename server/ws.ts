import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { Broker, BrokerEvent } from './bus';

// 浏览器实时通道：顾客触屏与站员台共用 /ws，服务端把总线事件扇出给所有连接。
export class WSHub {
  private clients = new Set<WebSocket>();
  private wss?: WebSocketServer;

  constructor(private readonly broker: Broker) {
    broker.subscribe((event) => this.broadcast(event));
  }

  attach(server: HttpServer): void {
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20 });
    this.wss.on('connection', (ws) => {
      this.clients.add(ws);
      ws.send(JSON.stringify({ type: 'hello', ts: Date.now() }));
      const heartbeat = setInterval(() => {
        try {
          ws.ping();
        } catch {
          // 连接已关闭
        }
      }, 25_000);
      ws.on('close', () => {
        clearInterval(heartbeat);
        this.clients.delete(ws);
      });
      ws.on('error', () => {
        clearInterval(heartbeat);
        this.clients.delete(ws);
      });
    });
  }

  broadcast(event: BrokerEvent): void {
    const data = JSON.stringify({ ...event, ts: Date.now() });
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    }
  }

  get size(): number {
    return this.clients.size;
  }
}
