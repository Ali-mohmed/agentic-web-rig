// The page's own state: a plain in-memory list. The page's buttons and the assistant's
// site actions both call these functions, so they obey the same rules.

export class Page {
  static items = ["Write a note for the list"];
  static version = 1;

  /** Return a fresh copy of the page state. */
  static getState() {
    return {
      title: document.title,
      items: [...Page.items],
      version: Page.version,
      can_undo_clear: false,
    };
  }

  /** Add one item. */
  static add(text) {
    const value = String(text ?? "").trim();
    if (!value) {
      return { ok: false, reason: "An item needs some text.", field: "text" };
    }
    if (value.length > 200) {
      return { ok: false, reason: "An item can be at most 200 characters.", field: "text" };
    }
    Page.items.push(value);
    Page.version += 1;
    Page.render();
    return { ok: true, added: value, ...Page.getState() };
  }

  /** Empty the list. This cannot be undone: the items are gone. */
  static clear() {
    const removed = Page.items.length;
    Page.items = [];
    Page.version += 1;
    Page.render();
    return { ok: true, removed, ...Page.getState() };
  }

  /** Draw the list on the page. */
  static render() {
    const list = document.querySelector("#items");
    if (!list) {
      return;
    }
    list.replaceChildren();
    for (const item of Page.items) {
      const li = document.createElement("li");
      li.textContent = item;
      list.append(li);
    }
    const status = document.querySelector("#list-status");
    if (status) {
      status.textContent = Page.items.length ? `${Page.items.length} item(s).` : "The list is empty.";
    }
  }

  /** Wire the page's own controls. */
  static start() {
    Page.render();
    document.querySelector("#add-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = document.querySelector("#new-item");
      const result = Page.add(input.value);
      if (result.ok) {
        input.value = "";
      } else {
        document.querySelector("#list-status").textContent = result.reason;
      }
    });
    document.querySelector("#clear-items")?.addEventListener("click", () => {
      if (confirm("Clear every item from the list? This cannot be undone.")) {
        Page.clear();
      }
    });
  }
}

if (typeof window !== "undefined") {
  Page.start();
}

// Registers this page's operations with the agent runtime. agent-manifest.json loads this
// module through "actions.module", and only the names in "actions.agentTools" become model
// tools, called website_<name>.

class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.readAction());
    actions.register(SiteActions.addAction());
    actions.register(SiteActions.clearAction());
  }

  static readAction() {
    return {
      name: "get_page_state",
      description: "Read the list on this page, its version and the page title. Call it before answering anything about the list.",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Page.getState(),
    };
  }

  static addAction() {
    return {
      name: "add_item",
      description: "Call it only when the visitor asks. Adds one item to the visible list and returns the new list, or ok false with a reason.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1, maxLength: 200, description: "The item's text." },
        },
      },
      execute: (args) => Page.add(args.text),
    };
  }

  static clearAction() {
    return {
      name: "clear_items",
      description: "Call it only when the visitor asks to empty the list. Removes every item. This cannot be undone, so the visitor is asked to confirm before it runs.",
      effect: "irreversible",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: () => Page.clear(),
    };
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
