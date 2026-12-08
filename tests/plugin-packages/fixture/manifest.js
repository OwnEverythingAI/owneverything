export const manifest = {
  name: "customer-notes",
  version: "1.0.0",
  apiVersion: "^0.5.0",
  entities: [],
  permissions: ["customer-notes:read", "customer-notes:write"],
  actions: ["customer-notes.create", "customer-notes.list"],
  publishes: ["customer-notes.created"],
  subscribes: [],
};
