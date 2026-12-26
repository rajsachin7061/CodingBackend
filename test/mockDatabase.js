import mongoose from "mongoose";
import { RateWindow } from "../server/db.js";

export function browserHeaders(role = "user", token) {
  return {
    host: "app.example.org", origin: "https://app.example.org",
    "x-session-role": role, "x-csrf-protection": "1",
    ...(token ? { cookie: "__Host-leaders-" + role + "=" + token } : {}),
  };
}

export function mockDatabase(t, update = async () => ({})) {
  process.env.CORS_ORIGIN = "https://app.example.org";
  process.env.MONGODB_URI = "mongodb://localhost/unused";
  t.mock.method(mongoose, "connect", async () => {});
  t.mock.method(RateWindow.collection, "updateOne", update);
  for (const model of Object.values(mongoose.models)) {
    t.mock.method(model, "createCollection", async () => {});
    t.mock.method(model, "createIndexes", async () => {});
  }
}
