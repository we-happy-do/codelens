// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AppShell } from "@/components/AppShell";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

const sheet = new CSSStyleSheet();
const css = readFileSync("src/app/globals.css", "utf8");
sheet.replaceSync(css.replace(/@import[^;]+;/g, ""));

function declaration(selector: string, property: string) {
  const rule = Array.from(sheet.cssRules).findLast(
    (rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule &&
      rule.selectorText.split(/,\s*/).includes(selector) &&
      !!rule.style.getPropertyValue(property),
  );
  return rule?.style.getPropertyValue(property) ?? "";
}

function contrastOnWhite(hex: string) {
  expect(hex).toMatch(/^#[a-f\d]{6}$/i);
  function linear(offset: number) {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }
  const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  return 1.05 / (luminance + 0.05);
}

it("keeps shared control borders at 3:1 or higher on white", () => {
  expect(contrastOnWhite(declaration(":root", "--cl-border-strong"))).toBeGreaterThanOrEqual(3);
});

it.each(["input", "textarea"])(
  "keeps %s placeholders opaque and at least 4.5:1 on white",
  (tag) => {
    const selector = `${tag}::placeholder`;
    const color = declaration(selector, "color").replace(/var\((--[\w-]+)\)/, (_, token: string) =>
      declaration(":root", token),
    );
    expect(contrastOnWhite(color)).toBeGreaterThanOrEqual(4.5);
    expect(declaration(selector, "opacity")).toBe("1");
  },
);

it("keeps the logout button border at least 3:1 on white before hover", () => {
  const header = document.createElement("div");
  header.innerHTML = renderToStaticMarkup(
    <AppShell activeNav="diagnose" title="问题定位">
      <div />
    </AppShell>,
  );
  const logout = header.querySelector('button[aria-label="退出登录"]');
  const token = logout?.className.match(/(?:^|\s)border-\[var\((--[\w-]+)\)\]/)?.[1];
  expect(contrastOnWhite(declaration(":root", token ?? ""))).toBeGreaterThanOrEqual(3);
});
