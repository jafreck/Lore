const MAX_RETRIES = 3;

export class JwtAuth {
  verify(token) {
    return validateFormat(token) && MAX_RETRIES > 0;
  }
}

export function validateFormat(token) {
  return typeof token === 'string' && token.length > 0;
}

function internalCheck(token) {
  return token.trim().length > 0;
}

export { MAX_RETRIES };
