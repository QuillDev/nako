/** urllib.parse.urlparse as group_overview uses it: the host, the port and the path, with the
 * ValueErrors Python raises (bad brackets, NFKC tricks, IP literals, ports). */
import { checkBracketedNetloc, checkNetloc, partition, rpartition } from "../ip.ts";
import { PyValueError, pyLower, pyRepr } from "../transcript/py.ts";

const C0_OR_SPACE = /^[\x00-\x20]+/;
const SCHEME_CHARS = /^[A-Za-z0-9+\-.]+$/;
const USES_PARAMS = new Set(["", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips", "mms", "sftp", "tel"]);
const isAsciiDigits = (s: string) => /^[0-9]+$/.test(s);
const valueError = (message: string) => new PyValueError(message);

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
    if (netloc.includes("[")) checkBracketedNetloc(netloc, valueError);
  }
  url = partition(url, "#")[0];
  url = partition(url, "?")[0];
  checkNetloc(netloc, valueError);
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
