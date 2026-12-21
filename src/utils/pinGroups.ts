export const PIN_GROUP_STORAGE_KEY = "nexclip.pin-groups.v1";

export type PinGroupState = {
  groups: string[];
  assignments: Record<string, string>;
};

export function readPinGroupState(): PinGroupState {
  try {
    const raw = localStorage.getItem(PIN_GROUP_STORAGE_KEY);
    if (!raw) return { groups: [], assignments: {} };

    const parsed = JSON.parse(raw) as Partial<PinGroupState>;
    const groups = Array.isArray(parsed.groups)
      ? [...new Set(parsed.groups.filter((group): group is string => typeof group === "string" && !!group.trim()))]
      : [];
    const assignments = parsed.assignments && typeof parsed.assignments === "object" && !Array.isArray(parsed.assignments)
      ? Object.fromEntries(
          Object.entries(parsed.assignments).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : {};

    return { groups, assignments };
  } catch {
    return { groups: [], assignments: {} };
  }
}

export function writePinGroupState(state: PinGroupState): void {
  try {
    localStorage.setItem(PIN_GROUP_STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    console.warn("[贴图分组] 保存失败", error);
  }
}

export function assignPinToGroup(pinId: string, groupName: string): PinGroupState {
  const current = readPinGroupState();
  const assignments = { ...current.assignments };
  const name = groupName.trim();

  if (name) assignments[pinId] = name;
  else delete assignments[pinId];

  const next = {
    groups: name && !current.groups.includes(name) ? [...current.groups, name] : current.groups,
    assignments,
  };
  writePinGroupState(next);
  return next;
}

export function removePinFromGroup(pinId: string): void {
  const current = readPinGroupState();
  const assignments = { ...current.assignments };
  delete assignments[pinId];
  writePinGroupState({ groups: current.groups, assignments });
}
