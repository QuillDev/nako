// `bun job-main.ts <job.json>`: runs one restart or update job (machine_job.ts) to the end.
import { Job } from "./machine_job.ts";

await new Job(process.argv[2]!).main();
