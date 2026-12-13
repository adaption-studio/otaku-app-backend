export interface RedisCommandDriver {
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
  set(key: string, value: string, ex: "EX", seconds: number): Promise<"OK">;
  set(key: string, value: string, ...options: string[]): Promise<"OK" | string | null>;
  del(...keys: string[]): Promise<number>;
  exists(key: string): Promise<boolean>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
}
