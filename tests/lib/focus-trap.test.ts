import { describe, expect, it } from "vitest";
import { trapTabKey } from "@/lib/focus-trap";

describe("trapTabKey", () => {
  function setup() {
    document.body.innerHTML = `
      <div id="dialog">
        <button id="first">First</button>
        <input id="middle" />
        <button id="last">Last</button>
      </div>
    `;
    const dialog = document.getElementById("dialog")!;
    const first = document.getElementById("first") as HTMLButtonElement;
    const middle = document.getElementById("middle") as HTMLInputElement;
    const last = document.getElementById("last") as HTMLButtonElement;
    return { dialog, first, middle, last };
  }

  function key(shiftKey: boolean) {
    return {
      key: "Tab",
      shiftKey,
      preventDefault: () => {},
    };
  }

  it("wraps forward from the last focusable back to the first", () => {
    const { dialog, first, last } = setup();
    last.focus();
    trapTabKey(key(false), dialog);
    expect(first).toHaveFocus();
  });

  it("wraps backward from the first focusable to the last", () => {
    const { dialog, first, last } = setup();
    first.focus();
    trapTabKey(key(true), dialog);
    expect(last).toHaveFocus();
  });

  it("leaves middle focusable elements to native Tab order", () => {
    const { dialog, middle } = setup();
    middle.focus();
    trapTabKey(key(false), dialog);
    expect(middle).toHaveFocus();
  });

  it("pulls focus back inside when activeElement is outside the dialog", () => {
    const { dialog, first } = setup();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    trapTabKey(key(false), dialog);
    expect(first).toHaveFocus();
  });
});
