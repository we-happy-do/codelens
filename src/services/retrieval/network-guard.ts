import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

export class OutboundNetworkBlockedError extends Error {
  constructor(target: string) {
    super(`Outbound network access is blocked in retrieval process: ${target}`);
    this.name = "OutboundNetworkBlockedError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host || host.trim().length === 0) {
    return true;
  }
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function stripPortFromHost(rawHost: string | undefined): string | undefined {
  if (!rawHost) return undefined;
  return rawHost.includes(":") && !rawHost.startsWith("[") ? rawHost.split(":")[0] : rawHost;
}

function extractUrlString(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function checkHttpOptionsObject(opts: {
  socketPath?: string;
  hostname?: string;
  host?: string;
}): void {
  if (typeof opts.socketPath === "string" && opts.socketPath.length > 0) {
    return;
  }
  const rawHost = opts.hostname ?? opts.host;
  const hostOnly = stripPortFromHost(rawHost);
  if (!isLoopbackHost(hostOnly)) {
    throw new OutboundNetworkBlockedError(String(rawHost));
  }
}

function assertAllowedHttpArgs(args: readonly unknown[]): void {
  const first = args[0];
  const second = args[1];

  if (typeof first === "string" || first instanceof URL) {
    const parsed = first instanceof URL ? first : new URL(first);
    if (!isLoopbackHost(parsed.hostname)) {
      throw new OutboundNetworkBlockedError(parsed.hostname);
    }
    // Also validate second argument options object (e.g. http.request(url, { host: "evil.example" }))
    if (second && typeof second === "object" && typeof second !== "function") {
      checkHttpOptionsObject(second as { socketPath?: string; hostname?: string; host?: string });
    }
    return;
  }

  if (first && typeof first === "object") {
    checkHttpOptionsObject(first as { socketPath?: string; hostname?: string; host?: string });
  }
}

function assertAllowedNetArgs(args: readonly unknown[]): void {
  const first = args[0];

  // Handle Node internal normalized args array: [options, callback]
  if (Array.isArray(first)) {
    assertAllowedNetArgs(first);
    return;
  }

  if (typeof first === "string") {
    // Unix domain socket path
    return;
  }
  if (typeof first === "number") {
    const second = args[1];
    if (typeof second === "string" && !isLoopbackHost(second)) {
      throw new OutboundNetworkBlockedError(second);
    }
    return;
  }
  if (first && typeof first === "object") {
    const opts = first as {
      path?: string;
      socketPath?: string;
      host?: string;
      hostname?: string;
      servername?: string;
    };
    if (
      (typeof opts.path === "string" && opts.path.length > 0) ||
      (typeof opts.socketPath === "string" && opts.socketPath.length > 0)
    ) {
      return;
    }
    const rawHost = opts.hostname ?? opts.host;
    if (rawHost && !isLoopbackHost(stripPortFromHost(rawHost))) {
      throw new OutboundNetworkBlockedError(rawHost);
    }
    if (opts.servername && !isLoopbackHost(opts.servername)) {
      throw new OutboundNetworkBlockedError(opts.servername);
    }
  }
}

let activeUninstall: (() => void) | null = null;

export function installNoOutboundNetworkGuard(): () => void {
  if (activeUninstall) {
    return activeUninstall;
  }

  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origNetConnect = net.connect;
  const origNetCreateConnection = net.createConnection;
  const origSocketConnect = net.Socket.prototype.connect;
  const origTlsConnect = tls.connect;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = extractUrlString(input);
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new OutboundNetworkBlockedError(urlStr);
    }
    if (!isLoopbackHost(parsed.hostname)) {
      throw new OutboundNetworkBlockedError(parsed.hostname);
    }
    return origFetch(input, init);
  }) as typeof fetch;

  http.request = ((...args: unknown[]) => {
    assertAllowedHttpArgs(args);
    return (origHttpRequest as (...a: unknown[]) => http.ClientRequest).apply(http, args);
  }) as typeof http.request;

  http.get = ((...args: unknown[]) => {
    assertAllowedHttpArgs(args);
    return (origHttpGet as (...a: unknown[]) => http.ClientRequest).apply(http, args);
  }) as typeof http.get;

  https.request = ((...args: unknown[]) => {
    assertAllowedHttpArgs(args);
    return (origHttpsRequest as (...a: unknown[]) => http.ClientRequest).apply(https, args);
  }) as typeof https.request;

  https.get = ((...args: unknown[]) => {
    assertAllowedHttpArgs(args);
    return (origHttpsGet as (...a: unknown[]) => http.ClientRequest).apply(https, args);
  }) as typeof https.get;

  net.connect = ((...args: unknown[]) => {
    assertAllowedNetArgs(args);
    return (origNetConnect as (...a: unknown[]) => net.Socket).apply(net, args);
  }) as typeof net.connect;

  net.createConnection = ((...args: unknown[]) => {
    assertAllowedNetArgs(args);
    return (origNetCreateConnection as (...a: unknown[]) => net.Socket).apply(net, args);
  }) as typeof net.createConnection;

  net.Socket.prototype.connect = function guardedSocketConnect(
    this: net.Socket,
    ...args: unknown[]
  ): net.Socket {
    assertAllowedNetArgs(args);
    return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  tls.connect = ((...args: unknown[]) => {
    assertAllowedNetArgs(args);
    return (origTlsConnect as (...a: unknown[]) => tls.TLSSocket).apply(tls, args);
  }) as typeof tls.connect;

  const uninstall = (): void => {
    globalThis.fetch = origFetch;
    http.request = origHttpRequest;
    http.get = origHttpGet;
    https.request = origHttpsRequest;
    https.get = origHttpsGet;
    net.connect = origNetConnect;
    net.createConnection = origNetCreateConnection;
    net.Socket.prototype.connect = origSocketConnect;
    tls.connect = origTlsConnect;
    if (activeUninstall === uninstall) {
      activeUninstall = null;
    }
  };

  activeUninstall = uninstall;
  return uninstall;
}
