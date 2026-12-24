import { z } from "zod";

export const PromptsSchema = z.record(z.string(), z.record(z.string(), z.string()));
