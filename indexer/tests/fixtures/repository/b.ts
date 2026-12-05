import { verifyToken as verify } from './a';
export function authenticate(token: string) { return verify(token); }
export function dispatch(verify: () => boolean) { return verify(); }
