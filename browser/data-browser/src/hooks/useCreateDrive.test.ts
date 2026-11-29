import { describe, expect, it } from "vitest";
import { nextDriveName } from "./useCreateDrive";

describe("nextDriveName", () => {
  it("uses the plain name on a device without drives", () => {
    expect(nextDriveName([])).toBe("My drive");
  });

  it("numbers the first extra drive 2", () => {
    expect(nextDriveName(["My drive", undefined, "Work"])).toBe("My drive 2");
  });

  it("picks the lowest free number", () => {
    expect(nextDriveName(["My drive", "My drive 3"])).toBe("My drive 2");
    expect(nextDriveName(["My drive", "My drive 2", "My drive 4"])).toBe(
      "My drive 3",
    );
  });

  it("stays compatible with the onboarding name check", () => {
    expect(
      /^(Welcome to Atomic|My drive( \d+)?|.+'s Drive)$/.test(
        nextDriveName(["My drive"]),
      ),
    ).toBe(true);
  });
});
