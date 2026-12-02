import type { LookupAddress } from "node:dns";
import { describe, expect, it } from "vitest";
import { isLocalhostName, localhostAwareLookup } from "./http.js";

describe("isLocalhostName", () => {
  it.each(["localhost", "liman.localhost", "e2e-abc123.localhost", "A.LOCALHOST", "x.localhost."])(
    "%s is loopback",
    (name) => {
      expect(isLocalhostName(name)).toBe(true);
    },
  );

  it.each(["example.com", "localhost.example.com", "notlocalhost", "localhostx"])(
    "%s is not",
    (name) => {
      expect(isLocalhostName(name)).toBe(false);
    },
  );
});

describe("localhostAwareLookup", () => {
  it("answers *.localhost with 127.0.0.1, in both callback shapes", async () => {
    const single = await new Promise<[string | LookupAddress[], number | undefined]>((resolve) => {
      localhostAwareLookup("app.localhost", {}, (_err, address, family) => {
        resolve([address, family]);
      });
    });
    expect(single).toEqual(["127.0.0.1", 4]);

    const all = await new Promise<string | LookupAddress[]>((resolve) => {
      localhostAwareLookup("app.localhost", { all: true }, (_err, address) => {
        resolve(address);
      });
    });
    expect(all).toEqual([{ address: "127.0.0.1", family: 4 }]);
  });
});
