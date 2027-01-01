// Match known PostgreSQL/Node transport failures and exact pg pool/client
// deadline messages. Do not classify validation/constraint/SQL defects as outages.
const transportCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "57P01",
  "57P02",
  "57P05"
]);
const transportMessages = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "Connection terminated",
  "Query read timeout",
  "Client has encountered a connection error and is not queryable",
  "Client was closed and is not queryable"
]);
function errorCode(error: Error): string {
  return "code" in error && typeof error.code === "string" ? error.code : "";
}
export function isDatabaseTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = errorCode(error);
  return (
    transportCodes.has(code) ||
    /^08[A-Z0-9]{3}$/u.test(code) ||
    transportMessages.has(error.message)
  );
}
export function isLocalDatabaseUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    isDatabaseTransportFailure(error) ||
    ["57014", "55P03", "57P03", "53300"].includes(errorCode(error))
  );
}
