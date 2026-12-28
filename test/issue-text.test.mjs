import assert from "node:assert/strict";
import { test } from "node:test";
import { derivedId, docToMarkdown, fillComment, pickLabels, slugOf } from "../src/lib/issue-text.mts";

const text = (t, marks) => ({ type: "text", text: t, ...(marks && { marks }) });
const p = (...content) => ({ type: "paragraph", content });

test("a tracker document becomes markdown", () => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [text("Rules")] },
      p(text("Be "), text("short", [{ type: "strong" }]), text(", see "), text("this", [{ type: "link", attrs: { href: "https://example.com" } }])),
      { type: "bullet_list", content: [{ type: "list_item", content: [p(text("one"))] }, { type: "list_item", content: [p(text("two")), { type: "bullet_list", content: [{ type: "list_item", content: [p(text("inner"))] }] }] }] },
      { type: "ordered_list", content: [{ type: "list_item", content: [p(text("first"))] }] },
      { type: "code_block", attrs: { language: "bash" }, content: [text("ls\n```\nend")] },
      { type: "mystery", content: [p(text("kept"))] },
    ],
  };
  assert.equal(
    docToMarkdown(doc),
    ["## Rules", "Be **short**, see [this](https://example.com)", "* one\n* two\n  * inner", "1. first", "````bash\nls\n```\nend\n````", "kept"].join("\n\n"),
  );
  assert.equal(docToMarkdown(null), "");
});

test("the comment's placeholders are filled once", () => {
  const issue = { id: "ABC-12", url: "https://t/ABC-12", title: "[WEB] Sort the shelf by {{ID}}, quickly & well, then stop" };
  assert.equal(slugOf(issue.title), "sort-the-shelf-by-id");
  assert.equal(fillComment("{{ID}} {{id}} {{NUMBER}} {{SLUG}} {{URL}} {{OTHER}}\n", issue), "ABC-12 abc-12 12 sort-the-shelf-by-id https://t/ABC-12 {{OTHER}}");
  assert.equal(fillComment("{{TITLE}}", issue), issue.title);
  assert.equal(slugOf("[APP] !!!"), "work");
});

test("derived ids are stable, differ by purpose and look like random ids", () => {
  const a = derivedId("k", "comment");
  assert.equal(a, derivedId("k", "comment"));
  assert.notEqual(a, derivedId("k", "related:ABC-1"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("one label from each group, spelled as the settings spell it", () => {
  const groups = { type: ["Bug", "Feature"], size: ["Small", "Large"] };
  assert.deepEqual(pickLabels(groups, ["large", "BUG"]), ["Bug", "Large"]);
  assert.deepEqual(pickLabels({}, []), []);
  assert.throws(() => pickLabels(groups, ["Bug"]), /one size label/);
  assert.throws(() => pickLabels({}, ["Bug"]), /No such label/);
});
