import { EventEmitter } from 'node:events';
import Redis from 'ioredis';

// 设备/业务事件总线：单进程时用进程内 EventEmitter；配置 REDIS_URL 时经 Redis Pub/Sub
// 中继，使“设备确认通道”成为独立于 HTTP 资料查询的真实通道。
export interface BrokerEvent {
  type: string;
  [key: string]: unknown;
}

export interface Broker {
  readonly kind: 'local' | 'redis';
  publish(event: BrokerEvent): void;
  subscribe(handler: (event: BrokerEvent) => void): void;
  close(): Promise<void>;
}

class LocalBroker extends EventEmitter implements Broker {
  readonly kind = 'local' as const;
  publish(event: BrokerEvent): void {
    this.emit('event', event);
  }
  subscribe(handler: (event: BrokerEvent) => void): void {
    this.on('event', handler);
  }
  async close(): Promise<void> {
    this.removeAllListeners();
  }
}

class RedisBroker implements Broker {
  readonly kind = 'redis' as const;
  private readonly emitter = new EventEmitter();
  private readonly pub: Redis;
  private readonly sub: Redis;

  constructor(url: string) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: true });
    this.sub = new Redis(url, { maxRetriesPerRequest: 2 });
    this.pub.on('error', () => undefined);
    this.sub.on('error', () => undefined);
    this.sub.subscribe('luggage:events').catch(() => undefined);
    this.sub.on('message', (_channel, message) => {
      try {
        this.emitter.emit('event', JSON.parse(message) as BrokerEvent);
      } catch {
        // 忽略无法解析的中继消息
      }
    });
  }

  publish(event: BrokerEvent): void {
    this.pub.publish('luggage:events', JSON.stringify(event)).catch(() => undefined);
  }

  subscribe(handler: (event: BrokerEvent) => void): void {
    this.emitter.on('event', handler);
  }

  async close(): Promise<void> {
    await Promise.all([this.pub.quit().catch(() => undefined), this.sub.quit().catch(() => undefined)]);
  }
}

export function createBroker(redisUrl?: string): Broker {
  if (!redisUrl) return new LocalBroker();
  try {
    return new RedisBroker(redisUrl);
  } catch {
    return new LocalBroker();
  }
}
