/** urllib.parse.urlparse as group_overview uses it: the host, the port and the path, with the
 * ValueErrors Python raises (bad brackets, NFKC tricks, IP literals, ports). */
import { PyValueError, pyLower, pyRepr } from "../transcript/py.ts";

const C0_OR_SPACE = /^[\x00-\x20]+/;
const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
const USES_PARAMS = new Set(["", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);

/** str.partition / str.rpartition */
const partition = (s: string, sep: string): [string, string, string] => {
  const i = s.indexOf(sep);
  return i < 0 ? [s, "", ""] : [s.slice(0, i), sep, s.slice(i + sep.length)];
};
const rpartition = (s: string, sep: string): [string, string, string] => {
  const i = s.lastIndexOf(sep);
  return i < 0 ? ["", "", s] : [s.slice(0, i), sep, s.slice(i + sep.length)];
};
const isAsciiDigits = (s: string) => /^[0-9]+$/.test(s);

/** ipaddress.IPv4Address(text) parses. */
function ipv4(text: string) {
  if (!text || text.includes("/")) return false;
  const octets = text.split(".");
  return octets.length === 4 && octets.every((o) => isAsciiDigits(o) && o.length <= 3 && !(o !== "0" && o[0] === "0") && Number(o) <= 255);
}

/** ipaddress.IPv6Address(text) parses. */
function ipv6(address: string) {
  if (address.includes("/")) return false;
  const [addr, sep, scope] = partition(address, "%");
  if (sep && (!scope || scope.includes("%"))) return false;
  if (!addr || [...addr].length > 45) return false;
  // str.split(':', maxsplit=9)
  const all = addr.split(":");
  const parts = all.length > 10 ? [...all.slice(0, 9), all.slice(9).join(":")] : all;
  if (parts.length < 3) return false;
  if (parts.at(-1)!.includes(".")) {
    if (!ipv4(parts.pop()!)) return false;
    parts.push("0", "0");
  }
  if (parts.length > 9) return false;
  let skip: number | null = null;
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i]) {
      if (skip !== null) return false;
      skip = i;
    }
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

function checkBracketedHost(hostname: string) {
  if (hostname.startsWith("v") || hostname.startsWith("V")) {
    if (!/^[vV][a-fA-F0-9]+\.[^\n]+$/.test(hostname) || hostname.endsWith("\n")) throw new PyValueError("IPvFuture address is invalid");
    return;
  }
  if (ipv4(hostname)) throw new PyValueError("An IPv4 address cannot be in brackets");
  if (!ipv6(hostname)) throw new PyValueError(`${pyRepr(hostname)} does not appear to be an IPv4 or IPv6 address`);
}

function checkBracketedNetloc(netloc: string) {
  const hostAndPort = rpartition(netloc, "@")[2];
  const [before, open, bracketed] = partition(hostAndPort, "[");
  let hostname: string;
  if (open) {
    if (before) throw new PyValueError("Invalid IPv6 URL");
    let port: string;
    [hostname, , port] = partition(bracketed, "]");
    if (port && !port.startsWith(":")) throw new PyValueError("Invalid IPv6 URL");
  } else hostname = partition(hostAndPort, ":")[0];
  checkBracketedHost(hostname);
}

function checkNetloc(netloc: string) {
  if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return;
  const n = netloc.replaceAll("@", "").replaceAll(":", "").replaceAll("#", "").replaceAll("?", "");
  const normalized = n.normalize("NFKC");
  if (n === normalized) return;
  for (const c of "/?#@:") {
    if (normalized.includes(c)) throw new PyValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

export type Parsed = { scheme: string; netloc: string; path: string; hostname: string | null; port: () => number | null };

/** urlparse(url) */
export function urlparse(raw: string): Parsed {
  let url = raw.replace(C0_OR_SPACE, "").replace(/[\t\r\n]/g, "");
  let scheme = "", netloc = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z]/.test(url) && SCHEME_CHARS.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    let end = url.length;
    for (const c of "/?#") {
      const i = url.indexOf(c, 2);
      if (i >= 0) end = Math.min(end, i);
    }
    netloc = url.slice(2, end);
    url = url.slice(end);
    if (netloc.includes("[") !== netloc.includes("]")) throw new PyValueError("Invalid IPv6 URL");
    if (netloc.includes("[")) checkBracketedNetloc(netloc);
  }
  url = partition(url, "#")[0];
  url = partition(url, "?")[0];
  checkNetloc(netloc);
  if (USES_PARAMS.has(scheme) && url.includes(";")) {
    const i = url.includes("/") ? url.indexOf(";", url.lastIndexOf("/")) : url.indexOf(";");
    if (i >= 0) url = url.slice(0, i);
  }
  // _hostinfo
  const hostinfo = rpartition(netloc, "@")[2];
  const [, open, bracketed] = partition(hostinfo, "[");
  let host: string, port: string;
  if (open) {
    let rest: string;
    [host, , rest] = partition(bracketed, "]");
    port = partition(rest, ":")[2];
  } else [host, , port] = partition(hostinfo, ":");
  let hostname: string | null = null;
  if (host) {
    const [name, percent, zone] = partition(host, "%");
    hostname = pyLower(name) + percent + zone;
  }
  return {
    scheme, netloc, path: url, hostname,
    port: () => {
      if (!port) return null;
      if (!isAsciiDigits(port)) throw new PyValueError(`Port could not be cast to integer value as ${pyRepr(port)}`);
      if (port.length > 4300) throw new PyValueError("Exceeds the limit (4300 digits) for integer string conversion");
      const value = Number(port.replace(/^0+(?=.)/, "").length > 6 ? Infinity : port);
      if (!(value <= 65535)) throw new PyValueError("Port out of range 0-65535");
      return value;
    },
  };
}
