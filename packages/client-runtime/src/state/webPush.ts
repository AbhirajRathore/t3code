import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createWebPushEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    config: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:web-push:config",
      tag: WS_METHODS.webPushGetConfig,
    }),
    register: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:web-push:register",
      tag: WS_METHODS.webPushRegister,
    }),
    unregister: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:web-push:unregister",
      tag: WS_METHODS.webPushUnregister,
    }),
    sendTest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:web-push:send-test",
      tag: WS_METHODS.webPushSendTest,
    }),
  };
}
