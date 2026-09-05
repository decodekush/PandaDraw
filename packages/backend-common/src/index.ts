export const JWT_SECRET = process.env.JWT_SECRET || "pandadraw-dev-secret-change-in-prod";
export const HTTP_PORT = Number(process.env.HTTP_PORT || process.env.PORT || 3001);
export const WS_PORT = Number(process.env.WS_PORT || process.env.PORT || 8080);
export const SNAPSHOT_INTERVAL_OPS = Number(process.env.SNAPSHOT_INTERVAL_OPS || 250);
