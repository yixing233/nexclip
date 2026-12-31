import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveArrowSelection,
  resolveDragHandleKeyAction,
  resolveEntryCardKeyAction,
  shouldWindowHandleEnterPaste,
} from "../src/utils/clipboardKeyboard.ts";

test("click A -> ArrowDown -> Enter selects B and pastes B exactly once", () => {
  const itemIds = [101, 102, 103];
  let selectedId = 101;
  let focusedId = 101;
  const pastedIds = [];

  // ArrowDown updates selectedId and syncs DOM focus to B (102)
  const nextId = resolveArrowSelection(itemIds, selectedId, "ArrowDown");
  assert.equal(nextId, 102);
  selectedId = nextId;
  focusedId = nextId;

  // Enter fires on focused card B first, then bubbles to window listener
  const enterEvent = { key: "Enter", repeat: false, defaultPrevented: false };
  const cardAction = resolveEntryCardKeyAction(enterEvent, {
    batchMode: false,
    isSelfTarget: true,
  });
  assert.equal(cardAction, "select-and-paste");
  enterEvent.defaultPrevented = true;
  selectedId = focusedId;
  pastedIds.push(focusedId);

  const windowShouldPaste = shouldWindowHandleEnterPaste(enterEvent, {
    batchMode: false,
    selectedId,
    isInteractiveTarget: false,
  });
  assert.equal(windowShouldPaste, false);
  if (windowShouldPaste) pastedIds.push(selectedId);

  assert.equal(selectedId, 102);
  assert.deepEqual(pastedIds, [102]);
});

test("ArrowUp and ArrowDown clamp to list boundaries and handle empty/unselected lists", () => {
  assert.equal(resolveArrowSelection([], null, "ArrowDown"), null);
  assert.equal(resolveArrowSelection([10, 20, 30], null, "ArrowDown"), 10);
  assert.equal(resolveArrowSelection([10, 20, 30], null, "ArrowUp"), 10);
  assert.equal(resolveArrowSelection([10, 20, 30], 30, "ArrowDown"), 30);
  assert.equal(resolveArrowSelection([10, 20, 30], 10, "ArrowUp"), 10);
  assert.equal(resolveArrowSelection([10, 20, 30], 20, "ArrowUp"), 10);
});

test("Tab navigation, inputs, and child buttons retain original behavior", () => {
  assert.equal(
    resolveEntryCardKeyAction(
      { key: "Tab", repeat: false },
      { batchMode: false, isSelfTarget: true },
    ),
    "none",
  );
  assert.equal(
    resolveEntryCardKeyAction(
      { key: "Enter", repeat: false },
      { batchMode: false, isSelfTarget: false },
    ),
    "none",
  );
  assert.equal(
    resolveEntryCardKeyAction(
      { key: " ", repeat: false },
      { batchMode: true, isSelfTarget: false },
    ),
    "none",
  );
  assert.equal(
    shouldWindowHandleEnterPaste(
      { key: "Enter", repeat: false, defaultPrevented: false },
      { batchMode: false, selectedId: 102, isInteractiveTarget: true },
    ),
    false,
  );
  // Window fallback still pastes when focus is on body (non-interactive) and event wasn't handled by a card
  assert.equal(
    shouldWindowHandleEnterPaste(
      { key: "Enter", repeat: false, defaultPrevented: false },
      { batchMode: false, selectedId: 102, isInteractiveTarget: false },
    ),
    true,
  );
});

test("holding Space in batch mode toggles only once and ignores key repeat", () => {
  let checked = false;
  const sequence = [
    { key: " ", repeat: false },
    { key: " ", repeat: true },
    { key: " ", repeat: true },
    { key: " ", repeat: true },
  ];

  const actions = sequence.map((event) => {
    const action = resolveEntryCardKeyAction(event, {
      batchMode: true,
      isSelfTarget: true,
    });
    if (action === "toggle-check") checked = !checked;
    return action;
  });

  assert.deepEqual(actions, ["toggle-check", "prevent-only", "prevent-only", "prevent-only"]);
  assert.equal(checked, true);

  // Batch mode also blocks window-level Enter paste
  assert.equal(
    shouldWindowHandleEnterPaste(
      { key: "Enter", repeat: false, defaultPrevented: false },
      { batchMode: true, selectedId: 101, isInteractiveTarget: false },
    ),
    false,
  );
});

test("drag handle keyboard activation uses copy fallback instead of OLE drag and ignores repeat", () => {
  assert.equal(resolveDragHandleKeyAction({ key: "Enter", repeat: false }), "copy-fallback");
  assert.equal(resolveDragHandleKeyAction({ key: " ", repeat: false }), "copy-fallback");
  assert.equal(resolveDragHandleKeyAction({ key: "Enter", repeat: true }), "prevent-only");
  assert.equal(resolveDragHandleKeyAction({ key: " ", repeat: true }), "prevent-only");
  assert.equal(resolveDragHandleKeyAction({ key: "Tab", repeat: false }), "none");
  assert.equal(
    resolveDragHandleKeyAction({ key: "Enter", repeat: false, ctrlKey: true }),
    "none",
  );
});
