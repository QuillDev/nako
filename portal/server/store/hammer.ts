import { Store } from "./store.ts";

export function hammer(store: Store, who: string, count: number) {
  const started = Date.now() / 1000, errors: string[] = [];
  for (let i = 0; i < count; i++) {
    try {
      store.createGroup(`${who} group ${i}`);
      store.deliver(who, `message ${i}`);
      store.setThreadMeta(`${who}-chat-${i % 7}`, { summary: `step ${i}` });
    } catch (error) {
      errors.push(String(error));
    }
  }
  return { errors, started, finished: Date.now() / 1000 };
}

if (import.meta.main) {
  const [, , path, who, count] = process.argv;
  const store = new Store(path);
  try {
    console.log(JSON.stringify(hammer(store, who, Number(count))));
  } finally {
    store.close();
  }
}
