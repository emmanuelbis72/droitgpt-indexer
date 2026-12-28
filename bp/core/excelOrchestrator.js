import { createDeepSeekClient } from "./deepseekClient.js";
import { measureCall } from "./aiUsage.js";
import { excelSystemPrompt, excelBlueprintPrompt } from "./excelPrompts.js";
import { buildExcelFromBlueprint } from "./excelAssembler.js";
import { getExcelTemplateBlueprint } from "./excelTemplates.js";
import { compileWorkbook } from "./excelWorkbook.js";

const numeric = (t) => ["number", "money", "percent"].includes(t);
function check(ok, message) {
  if (!ok) throw new Error(message);
}
function label(value, max = 60) {
  check(
    typeof value === "string" && value.trim() && value.length <= max && !/[\u0000-\u001F\uFFFE\uFFFF]/.test(value),
    "Invalid label or length",
  );
  return value.trim();
}
function id(value) {
  check(typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(value), "Invalid identifier");
  return value;
}
function array(value, min, max, name) {
  check(
    Array.isArray(value) && value.length >= min && value.length <= max,
    name + " needs " + min + "-" + max + " entries",
  );
  return value;
}
function distinct(items, name) {
  check(new Set(items.map((v) => v.toLowerCase())).size === items.length, "Duplicate " + name);
}
export function normalizeBrief(input = {}) {
  const ctx = input.ctx || {};
  const prompt = String(input.prompt || ctx.prompt || ctx.notes || "").trim();
  if (prompt.length < 20 || prompt.length > 3000) throw new Error("INVALID_BRIEF");
  const currency = String(ctx.currency || input.currency || "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("INVALID_BRIEF");
  return {
    lang: input.lang === "en" ? "en" : "fr",
    ctx: {
      prompt,
      currency,
      rows: [250, 500, 1000].includes(Number(ctx.rows)) ? Number(ctx.rows) : 500,
      protect: ctx.protect !== false,
      year:
        Number.isInteger(ctx.year) && ctx.year >= 1901 && ctx.year <= 9998
          ? ctx.year
          : new Date().getUTCFullYear(),
      appName: String(ctx.appName || "")
        .trim()
        .replace(/[\u0000-\u001F]/g, " ")
        .slice(0, 65),
    },
  };
}

// Project untrusted JSON onto a small calculation language. No AI-provided Excel code.
export function validateDesign(raw, { lang, ctx }) {
  const refs = new Map();
  const tables = array(raw.tables, 1, 5, "tables").map((t, ti) => {
    const key = id(t.id);
    const name = label(t.name, 26)
      .replace(/[\\/?*[\]:'!]/g, " ")
      .trim();
    check(
      name && !/^(history|guide|listes|lists|dashboard|tableau de bord|fiche|record|monthly|mensuel)$/i.test(name),
      "Reserved sheet name",
    );
    const fields = array(t.fields, 3, 16, "fields").map((f, fi) => {
      const out = { id: id(f.id), label: label(f.label, 48), type: f.type };
      check(!/^(contrôle ligne|row check)$/i.test(out.label), "Reserved field label");
      check(!f.formula, "Use only op and args, never formulas");
      check(["text", "date", "money", "number", "percent", "list"].includes(out.type), "Invalid field type");
      if (f.type === "list") {
        out.options = array(f.options, 2, 15, "options").map((o) => label(o, 40));
        distinct(out.options, "option");
      }
      if (f.op) {
        check(
          fi > 0 && ["add", "sub", "mul", "div", "days", "sumBy", "lookup", "below"].includes(f.op),
          "Invalid calculation",
        );
        out.op = f.op;
        out.args = array(
          f.args,
          ["sumBy", "lookup"].includes(f.op) ? 3 : 2,
          ["sumBy", "lookup"].includes(f.op) ? 3 : 2,
          "args",
        ).map((a) => label(a, 81));
      }
      refs.set(key + "." + out.id, { ti, fi, field: out });
      return out;
    });
    distinct(
      fields.map((f) => f.id),
      "field id",
    );
    distinct(
      fields.map((f) => f.label),
      "field label",
    );
    return { id: key, name, help: label(t.help, 220), fields };
  });
  distinct(
    tables.map((t) => t.id),
    "table id",
  );
  distinct(
    tables.map((t) => t.name),
    "table name",
  );
  const resolve = (key) => {
    check(refs.has(key), "Unknown field: " + String(key).slice(0, 80));
    return refs.get(key);
  };
  const done = new Set(),
    visiting = new Set();
  function visit(ref) {
    const { ti, fi, field: f } = ref;
    if (done.has(ref) || !f.op) return;
    check(!visiting.has(ref), "Circular calculation");
    visiting.add(ref);
    const args = f.args.map((a, i) => {
      const external = i > 0 && f.args.length === 3;
      const target = resolve(external ? a : tables[ti].id + "." + a);
      check(external ? target.ti !== ti : target.ti === ti && target.fi < fi, "Invalid reference order: " + a);
      visit(target);
      return target;
    });
    const [a, b, c] = args;
    if (c) {
      check(
        b.ti === c.ti &&
          (f.op === "lookup"
            ? f.type === c.field.type && f.type !== "list"
            : numeric(f.type) && numeric(c.field.type)),
        "Check remote calculation types",
      );
    } else {
      check(f.op === "below" ? f.type === "text" : numeric(f.type), "Invalid output type");
      check(
        [a, b].every((x) => (f.op === "days" ? x.field.type === "date" : numeric(x.field.type))),
        "Invalid operand types",
      );
    }
    visiting.delete(ref);
    done.add(ref);
  }
  refs.forEach(visit);
  check(done.size > 0, "Include at least one calculated field");
  const metrics = array(raw.metrics, 3, 6, "metrics").map((m) => {
    const r = resolve(m.field);
    check(["count", "sum", "average", "countIf", "sumIf"].includes(m.op), "Invalid metric");
    if (m.op === "count") check(!r.field.op, "Count input fields only");
    if (["sum", "average", "sumIf"].includes(m.op)) check(numeric(r.field.type), "Numeric metric required");
    const out = { label: label(m.label, 42), op: m.op, field: m.field };
    if (m.op.endsWith("If")) {
      const w = resolve(m.where);
      check(w.ti === r.ti && w.field.options?.includes(m.equals), "Invalid metric filter");
      Object.assign(out, { where: m.where, equals: m.equals });
    }
    return out;
  });
  const { group, op, title } = raw.chart || {};
  const field = op === "count" ? group : raw.chart.field;
  const g = resolve(group),
    v = resolve(field);
  check(
    g.field.type === "list" && g.ti === v.ti && (op === "count" || (op === "sum" && numeric(v.field.type))),
    "Invalid chart group or measure",
  );
  return {
    version: 3,
    app: {
      lang,
      currency: ctx.currency,
      name: label(ctx.appName || raw.title, 80),
      rows: ctx.rows,
      protect: ctx.protect,
      year: ctx.year,
    },
    purpose: label(raw.purpose, 240),
    tables,
    metrics,
    chart: { group, field, op, title: label(title, 70) },
  };
}

export async function designExcelApp(input) {
  const brief = normalizeBrief(input);
  const messages = [
    { role: "system", content: excelSystemPrompt(brief) },
    { role: "user", content: excelBlueprintPrompt(brief) },
  ];
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await measureCall(() =>
      createDeepSeekClient().chat.completions.create(
        {
          model: process.env.EXCEL_MODEL || "deepseek-flash",
          messages,
          thinking: { type: "disabled" },
          response_format: { type: "json_object" },
          temperature: 0.15,
          max_tokens: 5500,
        },
        { timeout: 75000, maxRetries: 0 },
      ),
    );
    const content = reply.choices[0]?.message?.content || "";
    try {
      const data = JSON.parse(content);
      if (data.unsupported) throw new Error("UNSUPPORTED_BRIEF");
      return validateDesign(data, brief);
    } catch (error) {
      if (error.message === "UNSUPPORTED_BRIEF") throw error;
      if (attempt) throw new Error("INVALID_DESIGN");
      messages.push(
        { role: "assistant", content },
        { role: "user", content: "Correct this error and return the complete JSON: " + error.message },
      );
    }
  }
}

export function excelName(name) {
  return (
    String(name || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .slice(0, 80) || "DOCGPT"
  );
}

export async function generateExcelApp({ lang = "fr", ctx = {} }) {
  const aliases = { stock_sales: "inventory_sales", project_budget: "ngo_budget_me" };
  const blueprint =
    ctx.design ||
    (ctx.prompt || ctx.notes?.trim()
      ? await designExcelApp({ lang, ctx })
      : getExcelTemplateBlueprint({ lang, ctx: { ...ctx, type: aliases[ctx.type] || ctx.type } }));
  if (!blueprint) throw new Error("INVALID_DESIGN");
  const xlsxBuffer =
    blueprint.version === 3 ? await compileWorkbook(blueprint) : await buildExcelFromBlueprint(blueprint);
  return { blueprint, xlsxBuffer, fileNameBase: excelName(blueprint.app.name) };
}
