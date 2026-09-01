import { createHmac } from "node:crypto";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export function mintTurnCredentials(
  secret: string,
  ttlSeconds: number,
  now: number,
): { username: string; credential: string } {
  const username = String(Math.floor(now / 1000) + ttlSeconds);
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential };
}

export function buildIceServers(
  host: string,
  secret: string,
  ttlSeconds: number,
  now: number,
): IceServer[] {
  const { username, credential } = mintTurnCredentials(secret, ttlSeconds, now);
  return [
    { urls: `stun:${host}:3478` },
    {
      urls: [
        `turn:${host}:3478?transport=udp`,
        `turn:${host}:3478?transport=tcp`,
      ],
      username,
      credential,
    },
  ];
}
