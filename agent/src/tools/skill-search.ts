/** A disk-wide find for a named skill file. Scoped searches and general file searches stay alone. */
export function searchedSkill(command: string): string | undefined {
  const pattern = /(?:^|[;&(\n]\s*)find\s+(?:\/|~|\$HOME|"\$HOME")\s+(?:-xdev\s+)?-(?:i?path|wholename)\s+['"]?([^\s'";)]+)/g;
  for (const match of command.matchAll(pattern)) {
    const name = match[1]?.match(/(?:^|[/*])([\w.-]+)\/(?:SKILL\.md$|(?:scripts|templates|assets|references)\/)/)?.[1];
    if (name) return name;
  }
  return undefined;
}

/** A find over the whole disk or home folder with no depth limit. These nearly always run into the timeout. */
export function searchesWholeDisk(command: string): boolean {
  const pattern = /(?:^|[;&|(\n]\s*)(?:timeout\s+\S+\s+)?find\s+(?:\/|(?:~|\$HOME|"\$HOME"|\/home\/[\w.-]+)\/?)(?=\s|$)([^;|\n]*)/g;
  return [...command.matchAll(pattern)].some((match) => !/\s-maxdepth\s/.test(match[1] ?? ""));
}
