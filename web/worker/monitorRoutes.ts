// Public application routes are handled separately by the App Router.
// Keep the list used for dispatch available to the independent policy matrix.
export const monitorServicePaths: readonly string[] = [
  "/api/ai/candidates",
  "/api/ai/history",
  "/api/ai/brief",
  "/api/ai/research",
  "/api/monitor/tick",
];
