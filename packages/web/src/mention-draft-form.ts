export interface HourlyDraft {
  value: string;
  hourlyDirty: boolean;
  focused: boolean;
}

/** Polling may refresh the saved limit, but never overwrite an editor that has focus or unsaved text. */
export function hourlyFromServer(draft: HourlyDraft, serverValue: number): HourlyDraft {
  if (draft.hourlyDirty || draft.focused) return draft;
  return { value: String(serverValue), hourlyDirty: false, focused: false };
}

/** A successful save or explicit validation reset is allowed to synchronize the input again. */
export function hourlySynced(draft: HourlyDraft, serverValue: number): HourlyDraft {
  return { value: String(serverValue), hourlyDirty: false, focused: draft.focused };
}
