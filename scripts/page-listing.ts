/**
 * Lists what's on a page for whoever is writing a step list: each control,
 * heading and message, with a selector that was tried and matches only it.
 *
 * Never reads what's been typed into a field, since that can be a password.
 */
import type { ElementHandle, Page } from "playwright";

const CONTROLS =
  "a, button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true], " +
  "[role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=option], [role=combobox]";
// Things a step's `expect` can look for.
const LANDMARKS = "h1, h2, h3, [role=alert], [role=status], [role=dialog]";
const MAX_LISTED = 150;

// A position says nothing about what the element is, so the selector quietly
// points at something else once the page is rearranged.
const POSITION = /:nth-|:first-|:last-|:only-|\bnth=|:nth\(/;
// IDs made up by a framework, different after a rebuild or even a reload.
const GENERATED_ID = String.raw`[:«»]|\d{2,}$|\d{3,}|\d[a-z]+\d|^(radix|headlessui|mui|ember|react-)`;

/** Why a selector may stop working later, or null if it looks sturdy. */
export function fragileReason(selector: string): string | null {
  if (POSITION.test(selector)) return "depends on position";
  const ids = selector.replace(/"[^"]*"|'[^']*'/g, "").match(/#(\\.|[\w-])+/g) ?? [];
  if (ids.some((id) => new RegExp(GENERATED_ID, "i").test(id.slice(1).replace(/\\/g, "")))) {
    return "uses an id that looks generated";
  }
  return null;
}

/** Runs in the page. Selectors to try for an element, sturdiest first. */
function describeElement(el: any, generatedId: string) {
  const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const tag = el.tagName.toLowerCase();
  const type = tag === "input" ? el.type : "";
  const isButtonInput = ["submit", "button", "reset"].includes(type);

  const implicitRoles: Record<string, string> = { a: "link", button: "button", textarea: "textbox", h1: "heading", h2: "heading", h3: "heading" };
  const inputRoles: Record<string, string> = {
    submit: "button", button: "button", reset: "button", checkbox: "checkbox", radio: "radio",
    text: "textbox", email: "textbox", tel: "textbox", url: "textbox", search: "searchbox", number: "spinbutton",
  };
  const role =
    el.getAttribute("role") ??
    (tag === "select" ? (el.multiple || el.size > 1 ? "listbox" : "combobox") : tag === "input" ? inputRoles[type] : implicitRoles[tag]);

  // An editable element's text is what someone typed into it.
  const text = tag === "select" || tag === "textarea" || el.isContentEditable ? "" : clean(el.innerText);
  const name =
    clean(el.getAttribute("aria-label")) ||
    clean(el.labels?.[0]?.innerText) ||
    (isButtonInput ? clean(el.value) : text) ||
    clean(el.querySelector("img[alt]")?.alt) ||
    clean(el.getAttribute("placeholder")) ||
    clean(el.title);

  const candidates: string[] = [];
  const own = (node: any): string[] => {
    const found: string[] = [];
    for (const attr of ["data-testid", "data-test-id", "data-test", "data-cy", "data-qa"]) {
      const value = node.getAttribute(attr);
      if (value) found.push(`[${attr}=${quote(value)}]`);
    }
    if (node.id && !new RegExp(generatedId, "i").test(node.id)) found.push(`#${CSS.escape(node.id)}`);
    return found;
  };
  candidates.push(...own(el));
  const nameAttr = el.getAttribute("name");
  if (nameAttr && ["input", "select", "textarea"].includes(tag) && type !== "radio") {
    candidates.push(`${tag}[name=${quote(nameAttr)}]`);
  }
  for (const attr of ["aria-label", "placeholder"]) {
    const value = el.getAttribute(attr);
    if (value) candidates.push(`${tag}[${attr}=${quote(value)}]`);
  }
  // Text with a number in it is often a count, a price or a date.
  if (role && name && name.length <= 60) {
    const byName = `role=${role}[name=${quote(name)}]`;
    if (!/\d/.test(name)) candidates.push(byName);
  }

  // Last resort: the way down from the nearest ancestor with a sturdy name.
  let path = "";
  for (let node = el; node && node !== document.body; node = node.parentElement) {
    const anchors = node === el ? [] : own(node).filter((s) => document.querySelectorAll(s).length === 1);
    if (anchors.length) {
      path = `${anchors[0]} > ${path}`;
      break;
    }
    const siblings = Array.from(node.parentElement?.children ?? []).filter((s: any) => s.tagName === node.tagName);
    path = `${node.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(node) + 1})${path ? ` > ${path}` : ""}`;
  }
  candidates.push(path);

  return {
    kind: type && !isButtonInput ? `${type} field` : role ?? tag,
    name: name.slice(0, 80),
    disabled: Boolean(el.disabled),
    options:
      tag === "select"
        ? Array.from(el.options as any[]).slice(0, 20).map((o) => `${JSON.stringify(o.value)} (${clean(o.label)})`)
        : [],
    candidates,
  };
}

async function describe(page: Page, handle: ElementHandle): Promise<string | null> {
  if (!(await handle.isVisible())) return null;
  const { kind, name, disabled, options, candidates } = await handle.evaluate(describeElement as any, GENERATED_ID) as ReturnType<typeof describeElement>;
  for (const selector of candidates) {
    const match = page.locator(selector);
    // Uniqueness alone could mean it's the only match but the wrong element.
    const ok = await match.count().then(
      async (n) => n === 1 && (await match.evaluate((el, other) => el === other, handle, { timeout: 1000 })),
      () => false
    );
    if (!ok) continue;
    const reason = fragileReason(selector);
    return (
      `  ${kind} "${name}"${disabled ? " (disabled)" : ""}\n      ${selector}${reason ? `   <- fragile: ${reason}` : ""}` +
      (options.length ? `\n      options: ${options.join(", ")}` : "")
    );
  }
  return `  ${kind} "${name}"\n      (no selector found that matches only this)`;
}

export async function listPage(page: Page): Promise<string> {
  const lines: string[] = [];
  // tsx wraps named functions in a helper that doesn't exist in the page.
  await page.evaluate("globalThis.__name ??= (fn) => fn");
  for (const [title, selector] of [["Controls", CONTROLS], ["Headings and messages", LANDMARKS]]) {
    const found: string[] = [];
    for (const handle of await page.locator(selector).elementHandles()) {
      if (found.length === MAX_LISTED) {
        found.push(`  ... only the first ${MAX_LISTED} are listed`);
        break;
      }
      // Skipped if the page replaces it while this is looking.
      const line = await describe(page, handle).catch((err) => {
        if (/context was destroyed|disposed|not attached/i.test(err.message)) return null;
        throw err;
      });
      if (line) found.push(line);
    }
    lines.push(`${title}:`, ...(found.length ? found : ["  (none)"]));
  }
  const frames = await page.locator("iframe").count();
  if (frames) lines.push(`Not listed: the contents of ${frames} embedded frame(s), which steps can't reach.`);
  return lines.join("\n");
}
