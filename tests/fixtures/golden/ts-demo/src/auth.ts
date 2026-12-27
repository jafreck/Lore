export interface AuthProvider {
  verify(token: string): boolean;
}

export const MAX_RETRIES = 3;

export class JwtAuth implements AuthProvider {
  verify(token: string): boolean {
    return validateFormat(token) && MAX_RETRIES > 0;
  }
}

export function validateFormat(token: string): boolean {
  return token.length > 0;
}
