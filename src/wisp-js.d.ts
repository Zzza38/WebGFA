// @mercuryworkshop/wisp-js ships no types. This covers the parts src/spotify-web.ts uses.
declare module "@mercuryworkshop/wisp-js/server" {
  import type { IncomingMessage } from "node:http";
  import type { Duplex } from "node:stream";

  type PortEntry = number | [start: number, end: number];
  interface WispOptions {
    hostname_blacklist: RegExp[] | null;
    hostname_whitelist: RegExp[] | null;
    port_blacklist: PortEntry[] | null;
    port_whitelist: PortEntry[] | null;
    allow_direct_ip: boolean;
    allow_private_ips: boolean;
    allow_loopback_ips: boolean;
    stream_limit_per_host: number;
    stream_limit_total: number;
    allow_udp_streams: boolean;
    allow_tcp_streams: boolean;
    dns_ttl: number;
    dns_cache_size: number;
    dns_method: "lookup" | "resolve" | ((hostname: string) => Promise<string>);
    dns_servers: string[] | null;
    dns_result_order: "ipv4first" | "ipv6first" | "verbatim";
    parse_real_ip: boolean;
    parse_real_ip_from: string[];
    send_buffer_size: number;
    wisp_version: 1 | 2;
    wisp_motd: string | null;
  }

  export const server: {
    options: WispOptions;
    routeRequest(request: IncomingMessage, socket: Duplex, head: Buffer, options?: Record<string, unknown>): void;
  };
  export const logging: {
    DEBUG: number; INFO: number; WARN: number; ERROR: number; NONE: number;
    set_level(level: number): void;
  };
}
