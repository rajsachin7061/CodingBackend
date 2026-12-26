// Keep date boundaries identical across deployments and the profile calendar.
const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});
export const dayKey = value => {
  const date = new Date(value);
  return Number.isFinite(+date) ? calendar.format(date) : "";
};
