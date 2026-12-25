/** The TypeScript a replay compares Blood with: this checkout's own, or another one named with `--ts <checkout>` after `bun install` in its agent/ and portal/server/. */
import { join, resolve } from "node:path";
const at = process.argv.indexOf("--ts");
const root = at < 0 ? join(import.meta.dir, "../..") : resolve(process.argv.splice(at, 2)[1]!);
export const load = (path: string) => import(join(root, path));
