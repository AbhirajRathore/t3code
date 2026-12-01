import type { ProviderDriverKind } from "@t3tools/contracts";
import { providerClients, resolveModelShortName } from "@t3tools/client-runtime/provider-clients";

export type ModelEsque = {
  slug: string;
  name: string;
  shortName?: string | undefined;
  subProvider?: string | undefined;
  aliases?: ReadonlyArray<string> | undefined;
  isDefault?: boolean | undefined;
  badge?: "new" | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingQualifier(value: string, qualifier: string | null | undefined): string {
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) {
    return value;
  }

  const pattern = new RegExp(`^${escapeRegExp(trimmedQualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return value.replace(pattern, "").trim() || value;
}

/**
 * Provider name shown beside a model. The driver's label (Claude, Codex) is enough until two
 * instances share a driver; then each instance's own name tells them apart. ACP Registry
 * entries are different agents behind one driver, so they always use their own name.
 */
export function providerInstanceLabel(
  entry: { readonly driverKind: ProviderDriverKind; readonly displayName: string },
  distinguish: boolean,
): string {
  const instanceName = entry.displayName.trim();
  const driverLabel = providerClients.get(entry.driverKind)?.label;
  if (!driverLabel) return instanceName;
  if (!instanceName) return driverLabel;
  if (entry.driverKind === "acpRegistry") return instanceName;
  if (!distinguish) return driverLabel;
  return instanceName.toLocaleLowerCase().includes(driverLabel.toLocaleLowerCase())
    ? instanceName
    : `${driverLabel} ${instanceName}`;
}

export function modelLabelWithProvider(modelLabel: string, providerLabel: string): string {
  if (!providerLabel) return modelLabel;
  if (modelLabel.toLocaleLowerCase().startsWith(providerLabel.toLocaleLowerCase())) {
    return modelLabel;
  }
  return `${providerLabel} ${modelLabel}`;
}

export function getDisplayModelName(
  model: ModelEsque,
  options?: { preferShortName?: boolean },
): string {
  const name = options?.preferShortName && model.shortName ? model.shortName : model.name;
  return stripLeadingQualifier(name, model.subProvider);
}

export function getTriggerDisplayModelName(
  model: ModelEsque,
  driverKind: ProviderDriverKind | null | undefined,
): string {
  const shortName = resolveModelShortName(model, driverKind);
  return getDisplayModelName({ ...model, shortName }, { preferShortName: true });
}
