// Tailwind drops a class that it does not know without a word. That is how the
// lines of the site diagram were never drawn, and how no field that was filled in
// wrongly was ever marked. Here every class on the pages must have a rule.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import tailwind from "tailwindcss";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Names that only mark an element for others, or for a script. */
const MARKS = /^(group|peer)(\/[a-z-]+)?$|^(toaster|destructive)$/;

/** The classes in what an element gets as its class names. */
function classesIn(node: ts.Node, found: Set<string>): void {
  const words = (text: string, openLeft = false, openRight = false) => {
    const all = text.split(/\s+/);
    // Next to a ${…} it is only a part of a word.
    if (openLeft && !/^\s/.test(text)) all.shift();
    if (openRight && !/\s$/.test(text)) all.pop();
    for (const w of all) if (w) found.add(w);
  };
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return words(node.text);
  if (ts.isTemplateExpression(node)) {
    words(node.head.text, false, true);
    for (const { expression, literal } of node.templateSpans) {
      classesIn(expression, found);
      words(literal.text, true, ts.isTemplateMiddle(literal));
    }
    return;
  }
  // `size === "sm" ? … : …`, `map["key"]`: words, but not classes.
  if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())) return;
  if (ts.isElementAccessExpression(node)) return classesIn(node.expression, found);
  if (ts.isPropertyAssignment(node)) {
    if (node.name.getText() !== "defaultVariants") classesIn(node.initializer, found);
    return;
  }
  if (ts.isCallExpression(node) && !/^(cn|cva)$/.test(node.expression.getText())) return;
  ts.forEachChild(node, (child) => classesIn(child, found));
}

function usedIn(file: string): Set<string> {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    const names = ts.isJsxAttribute(node) && /^(class|[a-z]+Class)Name$/.test(node.name.getText());
    if (names && node.initializer) classesIn(node.initializer, found);
    else if (ts.isCallExpression(node) && /^(cn|cva)$/.test(node.expression.getText())) classesIn(node, found);
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("every class on the pages has a rule", async () => {
  const files = readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => path.join(ROOT, "src", f));
  const sheet = path.join(ROOT, "src/index.css");
  const { root } = await postcss([tailwind({ config: path.join(ROOT, "tailwind.config.js") })]).process(readFileSync(sheet, "utf8"), { from: sheet });
  const known = new Set<string>();
  root.walkRules(({ selector }) => {
    // Escaped are a comma (\2c), a figure at the beginning (\32) and signs (\[).
    for (const [, name] of selector.matchAll(/\.((?:\\2c ?|\\3\d ?|\\.|[\w-])+)/g)) {
      known.add(name.replace(/\\2c ?/g, ",").replace(/\\3(\d) ?/g, "$1").replace(/\\(.)/g, "$1"));
    }
  });
  const missing = files.flatMap((f) => [...usedIn(f)].filter((c) => !known.has(c) && !MARKS.test(c)).map((c) => `${path.relative(ROOT, f)}: ${c}`));
  expect(files.length).toBeGreaterThan(50);
  expect(missing).toEqual([]);
});
