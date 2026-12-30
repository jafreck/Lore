import { JwtAuth } from './auth.js';

/**
 * @param {JwtAuth} auth
 * @param {string} token
 */
export function handleRequest(auth, token) {
  return auth.verify(token);
}

export function run(token) {
  const auth = new JwtAuth();
  return handleRequest(auth, token);
}
