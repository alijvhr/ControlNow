/* Contract: decide whether and when a terminal whose connection dropped is started again. */

const MAX_DELAY_SECONDS = 30;
const STABLE_MS = 30000;
// Retrying a refused login can lock the account or ban the address, so only connection failures are retried.
const REFUSED = /rejected|fingerprint|SSH host key|SSH key|private key|^Check the|^Choose |^Invalid|^Sign in/i;

export const canReconnect = (message) => !REFUSED.test(message ?? '');

export const reconnectDelay = (attempt) => Math.min(MAX_DELAY_SECONDS, 2 ** (attempt - 1));

/* A connection that held for a while starts the backoff over. One that keeps dropping does not. */
export const nextAttempt = (attempts = 0, connectedMs = 0) => (connectedMs > STABLE_MS ? 1 : attempts + 1);
