export function formatBookingTimestamp(value: Date | string | null | undefined): string {
  if (!value) return "N/A";

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "N/A";

  return `${new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Gaborone",
  }).format(date)} (Botswana time)`;
}
