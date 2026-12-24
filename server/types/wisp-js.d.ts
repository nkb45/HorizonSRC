declare module '@mercuryworkshop/wisp-js/server' {
  import type http from 'node:http';
  import type net from 'node:net';
  import type { Duplex } from 'node:stream';

  export interface WispSocketInterface {
    hostname: string;
    port: number;
    connect(ip_override?: string | null): Promise<void>;
    recv(): Promise<Buffer | Uint8Array | null>;
    send(data: Uint8Array | Buffer): Promise<void>;
    close(): Promise<void>;
    pause(): void;
    resume(): void;
  }

  export type WispSocketConstructor = new (hostname: string, port: number) => WispSocketInterface;

  export interface WispRouteOptions {
    TCPSocket?: WispSocketConstructor;
    UDPSocket?: WispSocketConstructor;
    ping_interval?: number;
    wisp_version?: number;
    wisp_extensions?: unknown[] | null;
  }

  export interface WispOptions {
    hostname_blacklist: RegExp[] | null;
    hostname_whitelist: RegExp[] | null;
    port_blacklist: Array<number | [number, number]> | null;
    port_whitelist: Array<number | [number, number]> | null;
    allow_direct_ip: boolean;
    allow_private_ips: boolean;
    allow_loopback_ips: boolean;
    client_ip_blacklist: string[] | null;
    client_ip_whitelist: string[] | null;
    stream_limit_per_host: number;
    stream_limit_total: number;
    allow_udp_streams: boolean;
    allow_tcp_streams: boolean;
    dns_ttl: number;
    dns_cache_size: number;
    dns_method: 'lookup' | 'resolve' | ((hostname: string) => Promise<string>);
    dns_servers: string[] | null;
    dns_result_order: 'verbatim' | 'ipv6first' | 'ipv4first';
    parse_real_ip: boolean;
    parse_real_ip_from: string[];
    send_buffer_size: number;
    wisp_version: number;
    wisp_motd: string | null;
  }

  export const server: {
    options: WispOptions;
    parse_real_ip(
      headers: http.IncomingHttpHeaders,
      client_ip: string | undefined
    ): string | undefined;
    routeRequest(
      request: http.IncomingMessage,
      socket: net.Socket | Duplex,
      head: Buffer,
      conn_options?: WispRouteOptions
    ): void;
  };
}
