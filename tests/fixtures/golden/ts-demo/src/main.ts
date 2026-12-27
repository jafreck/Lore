import { JwtAuth } from "./auth";

export function handleRequest(auth: JwtAuth, token: string): boolean {
  return auth.verify(token);
}

export function run(token: string): boolean {
  const auth = new JwtAuth();
  return handleRequest(auth, token);
}
