export function intersectAllowedConnectionIds(primary: unknown, secondary: unknown): string[] | null {
  const normalize = (value: unknown): string[] | null => {
    if (!Array.isArray(value)) return null;
    const ids = value.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
    );
    return ids.length > 0 ? ids : null;
  };

  const first = normalize(primary);
  const second = normalize(secondary);
  if (first && second) return first.filter((id) => second.includes(id));
  return first || second || null;
}
