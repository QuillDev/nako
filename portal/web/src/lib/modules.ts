import { api } from "@/lib/api"
import { createCachedResource } from "@/lib/external-store"

export type FieldValue = string | number | boolean | string[]
export type ModuleField = { key: string; label: string; kind: "text" | "longtext" | "number" | "switch" | "list" | "secret" | "preset" }
export type Module = { name: string; title: string; enabled: boolean; error: string | null; fields: ModuleField[]; settings: Record<string, FieldValue | null> }

const resource = createCachedResource(() => api<Module[]>("/api/modules"))

export const reloadModules = resource.reload

/** null until the first read; false when this agent has no modules; the list after. */
export const useModules = resource.use

export async function setModule(name: string, change: { enabled?: boolean; settings?: Module["settings"] }) {
  resource.publish(await api<Module[]>(`/api/modules/${encodeURIComponent(name)}`, { method: "POST", body: change }))
}
