/** ERP context documents. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildErpBackend, DEFAULT_ERP_SERVER_NAME, type ErpContextBackend } from "./erp.ts";
import type { FetchLike } from "./http.ts";
import { type DocumentSource, syncSource } from "./sync-source.ts";
import type { DocumentProvider, SourceSyncStats } from "./sync-types.ts";

export function erpSource(backend: ErpContextBackend): DocumentSource {
  return {
    source: "erp_context",
    prefix: "erp",
    folder: "ERP Context",
    link(id, heading) {
      const slug = heading.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      return `https://erp.fragile.co/context/${id}${slug ? `#${slug}` : ""}`;
    },
    list: async page => {
      const { data, pageInfo } = await backend.listDocs({ page, limit: 100 });
      return { data: data ?? [], more: Boolean(pageInfo?.hasNextPage) };
    },
    get: id => backend.getDoc(id),
  };
}

export function erpConfigured(rootHome: string, env: Record<string, string | undefined>, server?: string): boolean {
  return Boolean(env.NAKO_ERP_TOKEN?.trim()) || existsSync(join(rootHome, "mcp-tokens", `${server || DEFAULT_ERP_SERVER_NAME}.json`));
}

export function erpProvider(
  rootHome: string,
  env: Record<string, string | undefined>,
  options: { serverName?: string; apiUrl?: string; application?: FetchLike },
): DocumentProvider<SourceSyncStats | null> {
  return {
    source: "erp_context",
    label: "ERP",
    configured: Boolean(options.application) || erpConfigured(rootHome, env, options.serverName),
    async sync(store, { warnings, errors }) {
      const { backend, reason } = buildErpBackend(rootHome, { env, ...options });
      if (!backend) {
        warnings.push(`erp_context: skipped (${reason})`);
        return null;
      }
      const res = await syncSource(store, erpSource(backend));
      if (res.dirty_skipped.length) warnings.push(`erp_context: ${res.dirty_skipped.length} dirty doc(s) skipped`);
      if (res.errors.length) errors.push(`erp_context: ${res.errors.length} error(s), first=${res.errors[0]?.error.slice(0, 120)}`);
      return res;
    },
  };
}
