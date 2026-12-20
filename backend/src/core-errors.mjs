// Error types shared by the service core and both stores.
export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
// A conditional write lost a race: re-read and try again.
export class ConflictError extends Error {}
// An idempotency key already exists: the earlier receipt wins.
export class DuplicateKeyError extends Error {}
