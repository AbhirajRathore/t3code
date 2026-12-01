import type { ProjectEntryKind } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useState } from "react";

import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

/** Where a new entry goes: the folder it is created in, "" for the workspace root. */
export interface NewEntryRequest {
  readonly kind: ProjectEntryKind;
  readonly folder: string;
}

/**
 * Asks for a new file or folder's name. The name may hold `/`, which creates the folders between,
 * as VS Code's explorer does.
 */
export function NewEntryDialog(props: {
  readonly request: NewEntryRequest | null;
  readonly onCancel: () => void;
  readonly onCreate: (kind: ProjectEntryKind, relativePath: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const formId = useId();
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [requestFor, setRequestFor] = useState(props.request);
  if (requestFor !== props.request) {
    setRequestFor(props.request);
    setName("");
    setPending(false);
  }
  const request = props.request;
  const trimmed = name.trim().replace(/^\/+|\/+$/g, "");
  const invalid = trimmed
    .split("/")
    .some((segment) => segment === "" || segment === "." || segment === "..");

  const submit = async () => {
    if (request === null || invalid || pending) return;
    setPending(true);
    const relativePath = request.folder ? `${request.folder}/${trimmed}` : trimmed;
    const created = await props.onCreate(request.kind, relativePath);
    setPending(false);
    if (created) props.onCancel();
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
      open={request !== null}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {request?.kind === "directory" ? gt("New folder") : gt("New file")}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            className="flex flex-col gap-1.5"
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Input
              aria-label={request?.kind === "directory" ? gt("Folder name") : gt("File name")}
              autoFocus
              nativeInput
              onChange={(event) => setName(event.target.value)}
              placeholder={request?.kind === "directory" ? gt("Folder name") : gt("File name")}
              value={name}
            />
            {request?.folder ? (
              <p className="text-xs text-muted-foreground">
                {gt("In {folder}", { folder: request.folder })}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={props.onCancel} type="button" variant="ghost">
            {gt("Cancel")}
          </Button>
          <Button disabled={invalid || pending} form={formId} type="submit">
            {gt("Create")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
