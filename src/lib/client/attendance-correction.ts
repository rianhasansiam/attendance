export function localPunchTime(value: unknown) {
  if (!value) return "";
  const date = new Date(String(value));
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

export function correctionPunches(
  form: FormData,
  original: Record<string, unknown>,
) {
  function toIso(key: "checkInAt" | "checkOutAt") {
    const value = String(form.get(key) || "");
    if (!value) return null;
    // The form displays only minutes. Keep the exact punch when untouched.
    const saved = original[key];
    if (typeof saved === "string" && value === localPunchTime(saved))
      return saved;
    return new Date(value).toISOString();
  }
  return { checkInAt: toIso("checkInAt"), checkOutAt: toIso("checkOutAt") };
}
