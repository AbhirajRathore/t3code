import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import { Atom } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { createWebPushEnvironmentAtoms } from "./webPush.ts";

describe("createWebPushEnvironmentAtoms", () => {
  it("asks for the thread read grant before a device's subscription changes", () => {
    const webPush = createWebPushEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry, {} as EnvironmentRegistry["Service"])),
    );
    for (const command of [webPush.register, webPush.unregister, webPush.sendTest]) {
      expect(command.requiredScopes()).toEqual([AuthOrchestrationReadScope]);
    }
  });
});
