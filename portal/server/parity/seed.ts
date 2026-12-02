import { Store } from "../store/store.ts";

// Use Bun's own schema to initialize the test database before seeding credentials.
new Store(Bun.argv[2]!);
