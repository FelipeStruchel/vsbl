import { describe, it, expect } from "vitest";
import { mintTurnCredentials, buildIceServers } from "../src/turn.js";

describe("mintTurnCredentials", () => {
  it("matches a known HMAC-SHA1 vector", () => {
    expect(mintTurnCredentials("test-secret-please-change", 43200, 1735689600000)).toEqual({
      username: "1735732800",
      credential: "BeqBpjTjHVw1BlBp1LndWO2y3Pk=",
    });
  });

  it("matches a second known vector", () => {
    expect(mintTurnCredentials("abc123", 3600, 1000000000000)).toEqual({
      username: "1000003600",
      credential: "9nOC8sKjaaB24asDLM32m1eX5+A=",
    });
  });

  it("encodes expiry as unix-seconds plus ttl", () => {
    expect(mintTurnCredentials("s", 100, 5000).username).toBe("105");
  });
});

describe("buildIceServers", () => {
  it("returns a STUN entry and a credentialed TURN entry", () => {
    const list = buildIceServers("example.net", "s", 100, 5000);
    const cred = mintTurnCredentials("s", 100, 5000).credential;
    expect(list).toEqual([
      { urls: "stun:example.net:3478" },
      {
        urls: [
          "turn:example.net:3478?transport=udp",
          "turn:example.net:3478?transport=tcp",
        ],
        username: "105",
        credential: cred,
      },
    ]);
  });
});
