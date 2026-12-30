import { expect, test } from "vitest";
import { localTarget, qualifyLocation, recordedTarget } from "./location.ts";

test("a destination is a folder relative to the current one", () => {
  expect(localTarget("../feature", "/src/main")).toBe("/src/feature");
  expect(localTarget("/other", "/src/main")).toBe("/other");
});

test("every other destination is refused with the reason", () => {
  for (const target of ["ssh://worker/project", "ssh://worker", "https://example.com/project"]) {
    expect(() => localTarget(target, "/src/main")).toThrow(`${target} is not a folder on this machine. Teleport moves sessions only between local folders. The session stays in /src/main.`);
  }
  expect(() => localTarget("ssh://other/project", "/src/main", "workstation")).toThrow("is not a folder on this machine");
  expect(() => localTarget("/bad\nfolder", "/src/main")).toThrow("control characters");
});

test("a session that came from another machine still finds its folders here by their recorded names", () => {
  for (const path of ["/src/main", "C:/Users/me/dev"]) expect(localTarget(qualifyLocation(path, "workstation"), "/", "workstation")).toBe(path);
  expect(qualifyLocation("C:\\Users\\me", "workstation")).toBe("ssh://workstation/C:/Users/me");
  expect(qualifyLocation("/src/main")).toBe("/src/main");
});

test("a recorded folder without a machine name belongs to the machine where an arrived session began", () => {
  expect(recordedTarget("/src/main", "/src/feature")).toBe("/src/main");
  expect(recordedTarget("ssh://workstation/src/main", "/src/feature", "workstation")).toBe("/src/main");
  expect(() => recordedTarget("/src/main", "/src/feature", "workstation")).toThrow("/src/main is a folder of the machine where this session began");
});
