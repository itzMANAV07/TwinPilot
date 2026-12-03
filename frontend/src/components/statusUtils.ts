export type SemanticTone = "pass" | "warn" | "block" | "neutral" | "accent" | "offline";

export function statusToTone(status: string | undefined | null): SemanticTone {
  const norm = (status ?? "").toLowerCase();
  if (norm === "pass" || norm === "green" || norm === "ok") return "pass";
  if (norm === "warn" || norm === "amber") return "warn";
  if (norm === "block" || norm === "red") return "block";
  return "neutral";
}

export function statusToClass(status: string | undefined | null): string {
  const tone = statusToTone(status);
  if (tone === "pass") return "badge-pass";
  if (tone === "warn") return "badge-warn";
  if (tone === "block") return "badge-block";
  return "badge-neutral";
}
