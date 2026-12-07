import { pyRepr } from "./transcript/py.ts";

export type ValueErrorFactory = (message: string) => Error;

export function partition(s: string, sep: string): [string, string, string] {
  const i = s.indexOf(sep);
  return i < 0 ? [s, "", ""] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}

export function rpartition(s: string, sep: string): [string, string, string] {
  const i = s.lastIndexOf(sep);
  return i < 0 ? ["", "", s] : [s.slice(0, i), sep, s.slice(i + sep.length)];
}

/** Whether Python's `ipaddress.IPv4Address(text)` accepts `text`. */
export function isIpv4(text: string): boolean {
  if (!text || text.includes("/")) return false;
  const octets = text.split(".");
  return octets.length === 4 && octets.every((o) => /^[0-9]{1,3}$/.test(o) && !(o !== "0" && o[0] === "0") && Number(o) <= 255);
}

/** Whether Python's `ipaddress.IPv6Address(address)` accepts `address`. */
export function isIpv6(address: string): boolean {
  if (address.includes("/")) return false;
  const [addr, sep, scope] = partition(address, "%");
  if (sep && (!scope || scope.includes("%"))) return false;
  if (!addr || Array.from(addr).length > 45) return false;
  const all = addr.split(":");
  const parts = all.length > 10 ? [...all.slice(0, 9), all.slice(9).join(":")] : all;
  if (parts.length < 3) return false;
  if (parts.at(-1)!.includes(".")) {
    if (!isIpv4(parts.pop()!)) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skip: number | null = null;
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i]) continue;
    if (skip !== null) return false;
    skip = i;
  }
  let hi: number, lo: number;
  if (skip !== null) {
    hi = skip;
    lo = parts.length - skip - 1;
    if (!parts[0] && --hi) return false;
    if (!parts.at(-1) && --lo) return false;
    if (8 - (hi + lo) < 1) return false;
  } else {
    if (parts.length !== 8 || !parts[0] || !parts.at(-1)) return false;
    [hi, lo] = [8, 0];
  }
  const hextet = (h: string) => /^[0-9a-fA-F]{1,4}$/.test(h);
  return parts.slice(0, hi).every(hextet) && (lo === 0 || parts.slice(-lo).every(hextet));
}

export function checkBracketedNetloc(netloc: string, valueError: ValueErrorFactory): void {
  const hostAndPort = rpartition(netloc, "@")[2];
  const [before, open, bracketed] = partition(hostAndPort, "[");
  let hostname: string;
  if (open) {
    if (before) throw valueError("Invalid IPv6 URL");
    let port: string;
    [hostname, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) throw valueError("Invalid IPv6 URL");
  } else {
    hostname = partition(hostAndPort, ":")[0];
  }
  if (hostname.startsWith("v") || hostname.startsWith("V")) {
    if (!/^[vV][a-fA-F0-9]+\.[^\n]+$/u.test(hostname) || hostname.endsWith("\n")) throw valueError("IPvFuture address is invalid");
    return;
  }
  if (isIpv4(hostname)) throw valueError("An IPv4 address cannot be in brackets");
  if (!isIpv6(hostname)) throw valueError(`${pyRepr(hostname)} does not appear to be an IPv4 or IPv6 address`);
}

export function checkNetloc(netloc: string, valueError: ValueErrorFactory): void {
  if (!netloc || /^[\x00-\x7f]*$/u.test(netloc)) return;
  const n = netloc.replace(/[@:#?]/gu, "");
  const normalized = n.normalize("NFKC");
  if (n === normalized) return;
  for (const ch of "/?#@:") {
    if (normalized.includes(ch)) throw valueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}
