import { headers } from 'next/headers';
import { bridgeAuthorized, validateWebgfaSession } from './webgfa-identity';

export type Auth = { userId: string | null; authAt: number | null };

export async function getAuthValidator(): Promise<() => Auth> {
  const h = await headers();
  if (!bridgeAuthorized(h)) return () => ({ userId: null, authAt: null });
  const token = h.get('x-webgfa-session');
  return () => validateWebgfaSession(token);
}

export async function getAuth(): Promise<Auth> {
  return (await getAuthValidator())();
}

export async function getUserId(): Promise<string | null> {
  return (await getAuth()).userId;
}
