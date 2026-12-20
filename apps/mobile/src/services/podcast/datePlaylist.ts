export type DateRange = { from: string; to: string };

export function selectEndpoint(range: DateRange, endpoint: keyof DateRange, day: string): DateRange {
  if (endpoint === "from") return { from: day, to: day > range.to ? day : range.to };
  return { from: day < range.from ? day : range.from, to: day };
}

export function datePlaylist(range: DateRange, recordIds: string[]) {
  const { from, to } = range;
  return { id: `range:${from}:${to}`, title: from === to ? from : `${from} – ${to}`, recordIds };
}

export function playlistSettings(id: string, order: "shuffle" | "sequential", mode: "full" | "sentence") {
  return id.startsWith("range:") ? { order: "sequential" as const, mode: "full" as const } : { order, mode };
}

export function recentRecordIds(id: string, recordIds: string[]) {
  return id.startsWith("range:") ? recordIds : recordIds.slice(0, 60);
}
