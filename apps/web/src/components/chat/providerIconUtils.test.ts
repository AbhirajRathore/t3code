import { ProviderDriverKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { modelLabelWithProvider, providerInstanceLabel } from "./providerIconUtils";

const codex = ProviderDriverKind.make("codex");
const acpRegistry = ProviderDriverKind.make("acpRegistry");

describe("providerInstanceLabel", () => {
  it("uses the driver label while the instance needs no telling apart", () => {
    expect(providerInstanceLabel({ driverKind: codex, displayName: "Codex" }, false)).toBe("Codex");
    expect(providerInstanceLabel({ driverKind: codex, displayName: "Work" }, false)).toBe("Codex");
  });

  it("names each instance when another one shares the driver", () => {
    expect(providerInstanceLabel({ driverKind: codex, displayName: "Codex" }, true)).toBe("Codex");
    expect(providerInstanceLabel({ driverKind: codex, displayName: "Work" }, true)).toBe(
      "Codex Work",
    );
    // A name that already mentions the provider is not prefixed again.
    expect(providerInstanceLabel({ driverKind: codex, displayName: "Theo's Codex" }, true)).toBe(
      "Theo's Codex",
    );
  });

  it("always names ACP Registry agents by their own name", () => {
    expect(providerInstanceLabel({ driverKind: acpRegistry, displayName: "Goose" }, false)).toBe(
      "Goose",
    );
  });

  it("falls back to the instance name for a driver it does not know", () => {
    expect(
      providerInstanceLabel(
        { driverKind: ProviderDriverKind.make("someday"), displayName: "Someday" },
        false,
      ),
    ).toBe("Someday");
  });
});

describe("modelLabelWithProvider", () => {
  it("puts the provider before the model unless the model already starts with it", () => {
    expect(modelLabelWithProvider("GPT-5.4", "Codex Work")).toBe("Codex Work GPT-5.4");
    expect(modelLabelWithProvider("Claude Sonnet", "Claude")).toBe("Claude Sonnet");
    expect(modelLabelWithProvider("GPT-5.4", "")).toBe("GPT-5.4");
  });
});
