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

/** Provider name shown beside a model, such as Claude or Cursor. */
export function providerListLabel(
  driverKind: ProviderDriverKind | null | undefined,
  fallback?: string | null,
): string {
  const label = driverKind ? providerClients.get(driverKind)?.label : undefined;
  return label ?? fallback?.trim() ?? "";
}

export function modelLabelWithProvider(
  modelLabel: string,
  driverKind: ProviderDriverKind | null | undefined,
  fallback?: string | null,
): string {
  const provider = providerListLabel(driverKind, fallback);
  if (!provider) return modelLabel;
  if (modelLabel.toLocaleLowerCase().startsWith(provider.toLocaleLowerCase())) return modelLabel;
  return `${provider} ${modelLabel}`;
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
