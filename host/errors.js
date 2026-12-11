export class ApiError extends Error {
  constructor(status, code, description) {
    super(description);
    this.status = status;
    this.code = code;
  }
}

export const hidden = () => new ApiError(404, 'not_found', 'Resource unavailable.');
export const forbidden = () =>
  new ApiError(403, 'insufficient_scope', 'This operation requires additional permission.');
export const invalid = (message) => new ApiError(400, 'invalid_request', message);
export const conflict = (message) => new ApiError(409, 'conflict', message);
export const unauthenticated = () =>
  new ApiError(401, 'invalid_token', 'A current PIMS bearer session is required.');
