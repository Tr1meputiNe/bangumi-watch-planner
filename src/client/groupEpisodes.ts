// Preserve the order of first appearance, and sort only within each series.
export function groupEpisodes<T extends { subjectId: number }>(items: readonly T[], episode: (item: T) => number): T[][] {
  const groups = new Map<number, T[]>();
  for (const item of items) {
    const group = groups.get(item.subjectId);
    if (group) group.push(item);
    else groups.set(item.subjectId, [item]);
  }
  return [...groups.values()].map(group => group.sort((a, b) => episode(a) - episode(b)));
}
