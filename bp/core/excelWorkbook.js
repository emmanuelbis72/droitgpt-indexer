import ExcelJS from "exceljs";
import JSZip from "jszip";

const START = 6;
const navy = "102B36",
  green = "096851",
  pale = "DFF5EE",
  white = "FFFFFF",
  ink = "173641";
const letter = (i) => String.fromCharCode(65 + i);
const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb: "FF" + argb } });
const font = (argb, size = 11, bold = false) => ({ name: "Calibri", size, bold, color: { argb: "FF" + argb } });
const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
const criterion = (ref) => "SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(" + ref + ',"~","~~"),"*","~*"),"?","~?")';

function band(ws, row, start, end, text, bg = navy, fg = white, size = 11, height = 28) {
  if (end > start) ws.mergeCells(row, start, row, end);
  const cell = ws.getCell(row, start);
  cell.value = text;
  cell.font = font(fg, size, true);
  cell.fill = fill(bg);
  cell.alignment = { vertical: "middle", indent: 1, wrapText: true };
  ws.getRow(row).height = height;
  return cell;
}

function rowFormula(f, row, table, refs, en) {
  const local = (key) => refs.get(table.id + "." + key).col + row;
  const a = local(f.args[0]);
  if (f.args.length === 3) {
    const key = refs.get(f.args[1]).range,
      value = refs.get(f.args[2]).range;
    const exact = criterion(a);
    const localRange = refs.get(table.id + "." + f.args[0]).range.split("!")[1];
    const calc =
      f.op === "sumBy"
        ? "IF(COUNTIF(" +
          localRange +
          ',"="&' +
          exact +
          ')>1,"",SUMIF(' +
          key +
          ',"="&' +
          exact +
          "," +
          value +
          "))"
        : "IFERROR(INDEX(" +
          value +
          ",MATCH(IF(ISTEXT(" +
          a +
          ")," +
          exact +
          "," +
          a +
          ")," +
          key +
          ",0))," +
          (f.type === "text" ? quote(en ? "Check ID" : "Vérifier le code") : '""') +
          ")";
    return "IF(" + a + '="","",' + calc + ")";
  }
  const b = local(f.args[1]);
  const expr = {
    add: a + "+" + b,
    sub: a + "-" + b,
    mul: a + "*" + b,
    days: a + "-" + b,
    div: "IF(" + b + '=0,"",' + a + "/" + b + ")",
    below: "IF(" + a + "<=" + b + ',"' + (en ? "ALERT" : "ALERTE") + '","OK")',
  }[f.op];
  return "IF(COUNT(" + a + "," + b + ')<2,"",' + expr + ")";
}

function summary(m, refs) {
  const r = refs.get(m.field).range;
  if (m.op === "count") return "COUNTA(" + r + ")";
  if (m.op === "sum") return "SUM(" + r + ")";
  if (m.op === "average") return "IFERROR(AVERAGE(" + r + '),"")';
  const w = refs.get(m.where);
  const test = '"="&' + criterion(w.list + "!$" + w.listCol + "$" + (6 + w.field.options.indexOf(m.equals)));
  return m.op === "countIf"
    ? "COUNTIF(" + w.range + "," + test + ")"
    : "SUMIF(" + w.range + "," + test + "," + r + ")";
}

function relationships(plan, refs) {
  const parents = new Set(),
    links = new Map();
  for (const table of plan.tables)
    for (const field of table.fields) {
      if (!["sumBy", "lookup"].includes(field.op)) continue;
      const [key, remote] = field.args,
        local = table.id + "." + key;
      const [parent, child] = field.op === "sumBy" ? [local, remote] : [remote, local];
      if (refs.get(parent).field.op || refs.get(child).field.op) continue;
      parents.add(parent);
      links.set(child, parent);
    }
  return { parents, links };
}

function controls(table, refs, rel, t) {
  const inputs = table.fields.filter((f) => !f.op);
  const key = (f) => table.id + "." + f.id;
  const cell = (f) => refs.get(key(f)).col + "\u0001";
  const cells = inputs.map(cell);
  const checks = [];
  const add = (condition, fr, en) => checks.push([condition, quote(t(fr, en))]);
  add("COUNTA(" + cells.join(",") + ")=0", "", "");
  add(cells[0] + '=""', "1re colonne vide", "First field missing");
  for (const f of inputs) {
    const k = key(f),
      r = refs.get(k),
      c = cell(f);
    const eq = '"="&' + criterion(c);
    if (rel.parents.has(k)) {
      add(c + '=""', "Code requis", "Missing ID");
      add("COUNTIF(" + r.range + "," + eq + ")>1", "Code en double", "Duplicate ID");
    }
    if (rel.links.has(k)) {
      const parent = refs.get(rel.links.get(k));
      add(
        "OR(" + c + '="",COUNTIF(' + parent.range + "," + eq + ")<>1)",
        "Référence à vérifier",
        "Check reference",
      );
    }
    if (f.type === "list")
      add("AND(" + c + '<>"",COUNTIF(' + r.listName + "," + eq + ")=0)", "Choix inconnu", "Invalid choice");
  }
  const numbers = inputs.filter((f) => ["money", "date", "number", "percent"].includes(f.type)).map(cell);
  if (numbers.length)
    add(
      "COUNT(" + numbers.join(",") + ")<>COUNTA(" + numbers.join(",") + ")",
      "Valeur non numérique",
      "Invalid number",
    );
  const calc = table.fields.filter((f) => f.op);
  if (calc.length)
    add("OR(" + calc.map((f) => cell(f) + '=""').join(",") + ")", "Calcul incomplet", "Incomplete calculation");
  const alarms = calc.filter((f) => f.op === "below");
  if (alarms.length)
    add(
      "OR(" + alarms.map((f) => cell(f) + "=" + quote(t("ALERTE", "ALERT"))).join(",") + ")",
      "Seuil atteint",
      "Threshold reached",
    );
  const base = checks.reduceRight((acc, [test, value]) => "IF(" + test + "," + value + "," + acc + ")", '"OK"');
  return (row) => "IFERROR(" + base.replaceAll("\u0001", String(row)) + "," + quote(t("Erreur", "Error")) + ")";
}

function shortcut(tab, caption = tab.name) {
  return { formula: "HYPERLINK(" + quote("#'" + tab.name + "'!A1") + "," + quote(caption) + ")", result: caption };
}
function entry(c, type, formulae, value) {
  c.value = value;
  c.fill = fill("DCEEFF");
  c.font = font("114D88", 13, true);
  c.protection = { locked: false };
  c.dataValidation = {
    type,
    formulae,
    ...(type === "whole" ? { operator: "between" } : {}),
    showErrorMessage: true,
    errorStyle: "stop",
    error: "Choix invalide / Invalid choice",
  };
}
function workPages({ plan, refs, rel, data, guide, lists, dash, record, monthly, t, formats, END, nav, n }) {
  const range = (tab, col) => "'" + tab.name + "'!$" + col + "$6:$" + col + "$" + END;
  const name = t("Contrôle", "Check");
  const dateKey = (tab) => tab.fields.find((f) => f.type === "date" && !f.op);
  const sub = (ws, r, txt) => band(ws, r, 1, 9, txt, "EDF3F7", ink, 11, 40);
  const link = (ws, r, a, b, tab, caption) => band(ws, r, a, b, shortcut(tab, caption), "DBEFEA", green, 11, 30);
  for (const ws of [record, monthly].filter(Boolean)) {
    for (let j = 1; j <= 9; j++) ws.getColumn(j).width = 15;
    ws.pageSetup.fitToHeight = 1;
    ws.pageSetup.orientation = ws === record ? "portrait" : "landscape";
  }
  dash.pageSetup.fitToHeight = 1;
  link(dash, 4, 1, 3, record, t("Ouvrir la fiche", "Open record"));
  link(dash, 4, 4, 6, monthly || lists);
  link(dash, 4, 7, 9, guide, t("Mode d’emploi", "User guide"));
  for (const ws of [...data, lists]) {
    ws.unMergeCells("A1");
    const w = ws === lists ? Math.max(5, n) : plan.tables[data.indexOf(ws)].fields.length + 1;
    band(ws, 1, 1, w - 1, ws === lists ? t("Listes de choix", "Choices") : ws.name, navy, white, 16, 38);
    link(ws, 1, w, w, dash, t("Accueil", "Home"));
  }
  const names = lists.getColumn(n + 1);
  names.width = 28;
  band(lists, 5, n + 1, n + 1, t("Registres", "Registers"), navy, white, 10, 40);
  data.forEach((ws, i) => (lists.getCell(6 + i, n + 1).value = ws.name));
  lists.workbook.definedNames.add(
    lists.name + "!$" + names.letter + "$6:$" + names.letter + "$" + (5 + data.length),
    "Registers",
  );
  band(record, 1, 1, 7, plan.app.name, navy, white, 17, 45);
  link(record, 1, 8, 9, dash);
  sub(
    record,
    2,
    t("Sélectionnez un registre et le numéro de ligne Excel (6 à ", "Select a register and Excel row (6 to ") +
      END +
      t("). Imprimez uniquement cette feuille.", "). Print this sheet only."),
  );
  band(record, 3, 1, 2, t("Registre", "Register"), green);
  entry(band(record, 3, 3, 6, ""), "list", ["Registers"], data[0].name);
  band(record, 3, 7, 8, t("Ligne", "Row"), green);
  entry(record.getCell("I3"), "whole", [6, END], 6);
  const choice = (fn) =>
    plan.tables.reduceRight((s, tab, i) => "IF($C$3=" + quote(tab.name) + "," + fn(tab, i) + "," + s + ")", '""');
  const length = Math.max(...plan.tables.map((tab) => tab.fields.length));
  for (let j = 0; j <= length; j++) {
    const label = choice((tab) => (j === length ? quote(name) : quote(tab.fields[j]?.label || "")));
    const value = choice((tab) => {
      const f = tab.fields[j];
      if (j !== length && !f) return '""';
      const ref = "INDEX(" + range(tab, letter(j === length ? tab.fields.length : j)) + ",$I$3-5)";
      const fmt =
        f?.type === "date"
          ? "dd/mm/yyyy"
          : f?.type === "percent"
            ? "0.0%"
            : f?.type === "money"
              ? "#,##0.00"
              : null;
      const display = fmt
        ? "TEXT(" + ref + "," + quote(fmt) + ")" + (f.type === "money" ? '&" ' + plan.app.currency + '"' : "")
        : ref;
      return "IF(OR(ISBLANK(" + ref + ")," + ref + '=""),"",' + display + ")";
    });
    band(record, 5 + j, 1, 3, { formula: label }, j === length ? green : navy, white, 11, 39);
    band(record, 5 + j, 4, 9, { formula: "IFERROR(" + value + ',"")' }, j % 2 ? pale : "EDF3F7", ink, 12, 39);
  }
  band(record, 6 + length, 1, 9, t("Fiche interne de suivi • ", "Internal record • ") + plan.app.currency, green);
  record.pageSetup.printArea = "A1:I" + (6 + length);
  band(
    dash,
    nav++,
    1,
    9,
    t("QUALITÉ DES SAISIES   /   Filtrez la colonne Contrôle", "DATA QUALITY   /   Filter the Check column"),
    navy,
  );
  for (const tab of plan.tables) {
    const check = range(tab, letter(tab.fields.length));
    band(dash, nav, 1, 3, tab.name, "EDF3F7", ink);
    band(dash, nav, 4, 5, { formula: "COUNTIF(" + check + ',"OK")' }, pale, green);
    band(dash, nav, 6, 8, t("À vérifier", "Review"), "FFF1DC", "854B13");
    band(
      dash,
      nav++,
      9,
      9,
      { formula: "COUNTIF(" + check + ',"?*")-COUNTIF(' + check + ',"OK")' },
      "FFF1DC",
      "854B13",
    );
  }
  dash.pageSetup.printArea = "A1:I" + (nav - 1);
  if (monthly) {
    band(monthly, 1, 1, 7, t("Synthèse mensuelle", "Monthly overview"), navy, white, 17, 42);
    link(monthly, 1, 8, 9, dash);
    band(monthly, 2, 1, 2, t("Année", "Year"), green);
    entry(monthly.getCell("C2"), "whole", [1901, 9998], plan.app.year || new Date().getUTCFullYear());
    band(
      monthly,
      2,
      4,
      9,
      t(
        "Changez l’année en bleu. Seules les lignes datées sont prises en compte.",
        "Edit the blue year. Only dated records are included.",
      ),
      pale,
      ink,
      10,
      36,
    );
    let r = 4;
    for (const tab of plan.tables.filter(dateKey)) {
      const date = dateKey(tab),
        dr = refs.get(tab.id + "." + date.id).range;
      const measures = plan.metrics.filter((m) => m.op === "sum" && m.field.startsWith(tab.id + ".")).slice(0, 3);
      for (const owner of plan.tables)
        for (const f of owner.fields) {
          if (
            f.op !== "sumBy" ||
            measures.length >= 3 ||
            !f.args[2].startsWith(tab.id + ".") ||
            measures.some((m) => m.field === f.args[2])
          )
            continue;
          measures.push({ field: f.args[2], label: refs.get(f.args[2]).field.label });
        }
      band(monthly, r++, 1, 9, tab.name + "   /   " + date.label, green);
      band(monthly, r, 1, 2, t("Mois", "Month"), navy, white, 10, 36);
      band(monthly, r, 3, 3, t("Lignes", "Rows"), navy, white, 10, 36);
      measures.forEach((m, i) => band(monthly, r, 4 + 2 * i, 5 + 2 * i, m.label, navy, white, 10, 36));
      r++;
      const start = r;
      for (let month = 1; month <= 12; month++, r++) {
        band(monthly, r, 1, 2, { formula: "DATE($C$2," + month + ",1)" }, "EDF3F7", ink, 11, 23).numFmt = "mmmm";
        const criteria = dr + ',">="&A' + r + "," + dr + ',"<"&DATE($C$2,' + (month + 1) + ",1)";
        band(monthly, r, 3, 3, { formula: "COUNTIFS(" + criteria + ")" }, "EDF3F7", ink, 11, 23);
        measures.forEach((m, i) => {
          const ref = refs.get(m.field);
          band(
            monthly,
            r,
            4 + 2 * i,
            5 + 2 * i,
            { formula: "SUMIFS(" + ref.range + "," + criteria + ")" },
            month % 2 ? pale : "EDF3F7",
            green,
            11,
            23,
          ).numFmt = formats[ref.field.type];
        });
      }
      band(monthly, r, 1, 2, "Total", green);
      [3, ...measures.map((_, i) => 4 + 2 * i)].forEach((j) => {
        const col = letter(j - 1);
        const c = band(
          monthly,
          r,
          j,
          j === 3 ? 3 : j + 1,
          { formula: "SUM(" + col + start + ":" + col + (r - 1) + ")" },
          green,
        );
        if (j > 3) c.numFmt = formats[refs.get(measures[(j - 4) / 2].field).field.type];
      });
      r += 2;
    }
    const first = plan.tables.find(dateKey);
    const trend = r;
    band(
      monthly,
      r++,
      1,
      9,
      t("Activité mensuelle • nombre de lignes : ", "Monthly activity • records: ") + first.name,
      navy,
    );
    for (let month = 1; month <= 12; month++, r++) {
      band(
        monthly,
        r,
        1,
        2,
        t(
          [
            "Janvier",
            "Février",
            "Mars",
            "Avril",
            "Mai",
            "Juin",
            "Juillet",
            "Août",
            "Septembre",
            "Octobre",
            "Novembre",
            "Décembre",
          ][month - 1],
          [
            "January",
            "February",
            "March",
            "April",
            "May",
            "June",
            "July",
            "August",
            "September",
            "October",
            "November",
            "December",
          ][month - 1],
        ),
        "EDF3F7",
        ink,
        10,
        22,
      );
      band(monthly, r, 3, 3, { formula: "C" + (5 + month) }, pale, green, 10, 22);
    }
    monthly.pageSetup.printArea = "A1:I" + (r - 1);
    monthly.pageSetup.fitToHeight = 0;
    monthly.trendRow = trend;
    monthly.pageSetup.printTitlesRow = "1:2";
  }
  let r = 1;
  const section = (text) => band(guide, r++, 1, 9, text, green, white, 12, 32);
  const note = (text) => sub(guide, r++, text);
  band(guide, r, 1, 7, t("Guide pratique", "Field guide") + "   /   " + plan.app.name, navy, white, 15, 44);
  link(guide, r++, 8, 9, dash);
  note(plan.purpose);
  section(t("01   /   Première utilisation", "01   /   Getting started"));
  note(
    t(
      "Dupliquez le fichier vierge. Dans Listes, adaptez les cellules bleues avant la première saisie. Ne renommez plus un choix utilisé : les anciennes lignes conserveraient l’ancien nom.",
      "Keep a blank copy. Edit blue choices in Lists before entering data. Renaming an option does not update old rows.",
    ),
  );
  note(
    t(
      "Une ligne par opération. Commencez en ligne 6 et ne dépassez pas la ligne ",
      "One record per row. Start on row 6 and stop at row ",
    ) +
      END +
      t(
        ". Bleu : saisie. Vert : calcul. Collez uniquement des valeurs dans les champs bleus.",
        ". Blue: input. Green: formulas. Only paste values into blue cells.",
      ),
  );
  note(
    t("Devise unique : ", "Currency: ") +
      plan.app.currency +
      t(
        ". Saisissez un zéro pour une valeur nulle connue. Un champ vide peut bloquer le calcul. Saisissez les taux avec le signe %.",
        " . Enter known zeros explicitly. Blank values can prevent calculation. Enter rates with %.",
      ),
  );
  if (plan.app.protect !== false)
    note(
      t(
        "Protection contre les erreurs, sans mot de passe. Pour modifier la structure : Révision > Ôter la protection de la feuille. Travaillez sur une copie.",
        "Accidental edit protection, no password. Use Review > Unprotect Sheet to edit the structure on a copy.",
      ),
    );
  section(t("02   /   Saisie par registre", "02   /   Register instructions"));
  for (const [i, tab] of plan.tables.entries()) {
    link(guide, r++, 1, 9, data[i], tab.name + "   /   " + t("Ouvrir", "Open"));
    note(tab.help);
    for (const f of tab.fields) {
      const ref = refs.get(tab.id + "." + f.id);
      let detail = f.options
        ? t("Choisir dans Listes, colonne ", "Choose from Lists, column ") +
          ref.listCol +
          " : " +
          f.options.slice(0, 3).join(", ")
        : {
            date: t("Date Excel, par exemple 15/03/2026", "Excel date, e.g. 15/03/2026"),
            money:
              plan.app.currency +
              t(" • montant numérique, sans symbole", " • enter a number without currency symbols"),
            percent: t("Taux, par exemple 12 %", "Rate, e.g. 12%"),
            text: t("Texte ou code, conservez les zéros initiaux", "Text or code, preserve leading zeros"),
            number: t("Nombre sans unité", "Number without units"),
          }[f.type];
      const k = tab.id + "." + f.id;
      if (rel.parents.has(k))
        detail = t(
          "Code unique, par exemple REF-001. Ne le réutilisez pas sur une seconde ligne.",
          "Unique ID, e.g. REF-001. Do not repeat it on a second row.",
        );
      if (rel.links.has(k)) {
        const parent = refs.get(rel.links.get(k));
        detail =
          t("Reprenez exactement le code du registre ", "Reuse the exact code in ") +
          parent.sheet +
          " / " +
          parent.field.label +
          t(" (ex. REF-001).", " (e.g. REF-001).");
      }
      if (f.op) {
        const args = f.args.map((a) => {
          const v = refs.get(a.includes(".") ? a : tab.id + "." + a);
          return (a.includes(".") ? v.sheet + " / " : "") + v.field.label;
        });
        const sign = { add: "+", sub: "−", mul: "×", div: "÷", days: "−", below: "≤" }[f.op];
        detail = sign
          ? args.join(" " + sign + " ")
          : (f.op === "sumBy" ? t("Cumul de ", "Sum of ") : t("Recherche de ", "Lookup ")) +
            args[2] +
            t(" par ", " by ") +
            args[0];
      }
      band(guide, r, 1, 3, ref.col + "   " + f.label, f.op ? green : navy, white, 10, 40);
      band(guide, r++, 4, 9, detail, f.op ? pale : "EDF3F7", ink, 10, 40);
    }
  }
  section(t("03   /   Vérifier, corriger et imprimer", "03   /   Check, correct and print"));
  if (rel.links.size)
    note(
      t(
        "Essai sur une copie : créez REF-001 dans le registre maître. Ajoutez deux lignes liées avec ce code. Contrôlez le cumul ou le libellé retrouvé avant de saisir vos données.",
        "On a copy, enter REF-001 in the master register. Add two matching rows. Verify the sum or returned label before going live.",
      ),
    );
  note(
    t(
      "Filtrez Contrôle sur les valeurs autres que OK. Vérifiez les codes, les nombres et les champs manquants. Les totaux incluent les lignes filtrées ou signalées : corrigez-les avant décision.",
      "Filter Check for values other than OK. Check IDs, numbers and missing inputs. Totals include filtered or flagged rows. Correct them before making decisions.",
    ),
  );
  note(
    t(
      "Un code maître en double bloque son cumul. Une division par zéro reste vide. Les cumuls sans correspondance valent zéro. Le contrôle ne certifie pas l’exactitude des données.",
      "Duplicate master IDs block their sum. Division by zero stays blank. Unmatched totals are zero. Checks cannot guarantee data accuracy.",
    ),
  );
  if (monthly)
    note(
      t(
        "Dans Mensuel, modifiez l’année. Chaque bloc utilise la date indiquée dans son titre. Un paiement cumulé sur une commande est rattaché à la date de commande et non au jour de règlement.",
        "Edit the year in Monthly. Each block uses the date shown. Cumulative payments on orders are grouped by order date, not settlement date.",
      ),
    );
  note(
    t(
      "Dans Fiche, choisissez le registre puis le numéro de ligne visible à gauche dans Excel. Vérifiez l’identifiant et imprimez la feuille active uniquement. Sauvegardez régulièrement une copie datée.",
      "In Record choose the register and the Excel row number. Check the ID and print only the active sheet. Keep regular dated backups.",
    ),
  );
}

export async function compileWorkbook(plan) {
  const ROWS = [250, 500, 1000].includes(plan.app.rows) ? plan.app.rows : 500,
    END = START + ROWS - 1;
  const wb = new ExcelJS.Workbook();
  wb.creator = "DOCGPT";
  wb.title = plan.app.name;
  wb.calcProperties.fullCalcOnLoad = true;
  const en = plan.app.lang === "en";
  const t = (fr, english) => (en ? english : fr);
  const formats = {
    date: "dd/mm/yyyy",
    number: "#,##0.00;[Red](#,##0.00);0",
    percent: "0.0%;[Red](0.0%);0%",
    money:
      '#,##0.00 "' +
      plan.app.currency +
      '";[Red](#,##0.00) "' +
      plan.app.currency +
      '";0 "' +
      plan.app.currency +
      '"',
  };
  function sheet(name, color, frozen = 0) {
    const ws = wb.addWorksheet(name, {
      properties: { tabColor: { argb: "FF" + color }, defaultRowHeight: 19 },
      pageSetup: { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      views: [{ showGridLines: false, ...(frozen ? { state: "frozen", ySplit: frozen, xSplit: 1 } : {}) }],
    });
    ws.headerFooter.oddFooter = "&LDOCGPT&R&P / &N";
    return ws;
  }
  const dash = sheet(t("Tableau de bord", "Dashboard"), green);
  const data = plan.tables.map((table) => sheet(table.name, "307597", 5));
  const lists = sheet(t("Listes", "Lists"), "E49744", 5);
  const guide = sheet("Guide", navy);
  const record = sheet(t("Fiche", "Record"), "03777A");
  const monthly = plan.tables.some((tab) => tab.fields.some((f) => f.type === "date" && !f.op))
    ? sheet(t("Mensuel", "Monthly"), "BD741A", 2)
    : null;
  const refs = new Map();
  let n = 0;
  plan.tables.forEach((table, i) =>
    table.fields.forEach((field, j) => {
      const col = letter(j);
      const r = {
        col,
        field,
        sheet: table.name,
        range: "'" + table.name + "'!$" + col + "$" + START + ":$" + col + "$" + END,
      };
      refs.set(table.id + "." + field.id, r);
      if (field.options) {
        const dest = lists.getColumn(++n);
        dest.width = 30;
        r.list = lists.name;
        r.listCol = dest.letter;
        r.listName = "Options_" + n;
        band(lists, 4, n, n, table.name, navy);
        band(lists, 5, n, n, field.label, green, white, 11, 40);
        field.options.forEach((v, k) => {
          const c = lists.getCell(START + k, n);
          c.value = v;
          c.protection = { locked: false };
          c.font = font("185C9C");
          c.fill = fill("F0F7FC");
          c.numFmt = "@";
        });
        wb.definedNames.add(
          lists.name + "!$" + dest.letter + "$6:$" + dest.letter + "$" + (5 + field.options.length),
          r.listName,
        );
      }
    }),
  );
  band(lists, 1, 1, Math.max(5, n), t("Choix des menus déroulants", "Dropdown options"), navy, white, 16, 36);
  band(
    lists,
    2,
    1,
    Math.max(5, n),
    t(
      "Modifiez les libellés avant la première saisie. Les lignes déjà saisies ne seront pas renommées.",
      "Edit labels before entering records. Existing records will not be renamed.",
    ),
    pale,
    green,
    11,
    42,
  );
  const rel = relationships(plan, refs);
  let refNum = 0;
  for (const key of rel.parents) {
    const parent = refs.get(key);
    parent.referenceName = "Linked_" + ++refNum;
    wb.definedNames.add(parent.range, parent.referenceName);
  }
  for (const [i, table] of plan.tables.entries()) {
    const ws = data[i],
      width = table.fields.length + 1;
    band(ws, 1, 1, width, table.name, navy, white, 17, 38);
    band(ws, 2, 1, width, table.help, pale, ink, 11, 54);
    band(
      ws,
      3,
      1,
      width,
      t(
        "Bleu : saisie    /    Vert : calcul automatique    /    " + ROWS + " lignes",
        "Blue: input    /    Green: automatic    /    " + ROWS + " rows",
      ),
      "EDF3F7",
      ink,
      10,
      30,
    );
    ws.pageSetup.printTitlesRow = "1:5";
    ws.addTable({
      name: "Register_" + (i + 1),
      ref: "A5",
      headerRow: true,
      totalsRow: false,
      style: { theme: "TableStyleLight1", showRowStripes: false },
      columns: [
        ...table.fields.map((f) => ({ name: f.label, filterButton: true })),
        { name: t("Contrôle ligne", "Row check"), filterButton: true },
      ],
      rows: Array.from({ length: ROWS }, () => Array(width).fill(null)),
    });
    for (const [j, f] of table.fields.entries()) {
      const col = letter(j),
        ref = refs.get(table.id + "." + f.id);
      ws.getColumn(j + 1).width = Math.max(
        f.type === "money" ? 24 : 19,
        Math.min(36, f.label.length + 7),
        ...(f.options || []).map((v) => v.length + 3),
      );
      band(
        ws,
        4,
        j + 1,
        j + 1,
        f.op
          ? t("CALCUL", "AUTO")
          : f.options
            ? t("CHOIX", "LIST")
            : f.type === "money"
              ? plan.app.currency
              : f.type === "percent"
                ? "%"
                : f.type === "date"
                  ? "DATE"
                  : t("SAISIE", "INPUT"),
        f.op ? pale : "E4EDF7",
        f.op ? green : "22557B",
        9,
        20,
      );
      band(ws, 5, j + 1, j + 1, f.label, f.op ? green : navy, white, 11, 42);
      const range = col + START + ":" + col + END;
      const linked = refs.get(rel.links.get(table.id + "." + f.id));
      const validation = linked
        ? { type: "list", formulae: [linked.referenceName] }
        : f.options
          ? { type: "list", formulae: [ref.listName] }
          : f.type === "date"
            ? {
                type: "date",
                operator: "between",
                formulae: [new Date(Date.UTC(1900, 0, 1)), new Date(Date.UTC(9999, 11, 31))],
              }
            : formats[f.type]
              ? { type: "decimal", operator: "between", formulae: [-1e15, 1e15] }
              : null;
      if (!f.op && validation)
        ws.dataValidations.add(range, {
          ...validation,
          allowBlank: true,
          showErrorMessage: true,
          errorStyle: "stop",
          errorTitle: t("Saisie invalide", "Invalid entry"),
          error: t(
            "Respectez le type de la colonne ou la liste proposée.",
            "Use the column format or select a value from the list.",
          ),
        });
      for (let row = START; row <= END; row++) {
        const cell = ws.getCell(row, j + 1);
        if (!f.op) cell.protection = { locked: false };
        if (f.op) cell.value = { formula: rowFormula(f, row, table, refs, en) };
        cell.numFmt = formats[f.type] || (f.op ? "General" : "@");
        cell.font = font(f.op ? green : "165CA0", 11, Boolean(f.op));
        cell.fill = fill(f.op ? (row % 2 ? "EAF8F2" : "DFF3EB") : row % 2 ? white : "F2F7FB");
      }
      const unique = table.fields.some((other) => other.op === "sumBy" && other.args[0] === f.id);
      if (unique || f.op === "below") {
        const condition = unique
          ? "AND(" +
            col +
            '6<>"",COUNTIF($' +
            col +
            "$6:$" +
            col +
            "$" +
            END +
            ',"="&' +
            criterion(col + "6") +
            ")>1)"
          : col + '6="' + t("ALERTE", "ALERT") + '"';
        ws.addConditionalFormatting({
          ref: range,
          rules: [
            {
              type: "expression",
              formulae: [condition],
              style: { fill: fill("FFD8CD"), font: font("A83120", 11, true) },
            },
          ],
        });
      }
    }
    const check = controls(table, refs, rel, t);
    const c = letter(width - 1);
    ws.getColumn(width).width = 28;
    band(ws, 4, width, width, t("À VÉRIFIER", "REVIEW"), "FFF1DC", "854B13", 9, 20);
    band(ws, 5, width, width, t("Contrôle ligne", "Row check"), "84531B", white, 11, 42);
    for (let row = START; row <= END; row++) {
      const dest = ws.getCell(row, width);
      dest.value = { formula: check(row) };
      dest.font = font(green, 10, true);
      dest.fill = fill("F6F8F9");
    }
    ws.addConditionalFormatting({
      ref: c + "6:" + c + END,
      rules: [
        {
          type: "expression",
          formulae: ["AND(" + c + '6<>"",' + c + '6<>"OK")'],
          style: { fill: fill("FFE3AB"), font: font("854B13", 10, true) },
        },
      ],
    });
  }
  for (let i = 1; i <= 9; i++) {
    dash.getColumn(i).width = 14;
    guide.getColumn(i).width = 14;
  }
  band(
    dash,
    1,
    1,
    9,
    "DOCGPT     /     " + t("TABLEAU DE BORD", "DASHBOARD") + "     /     " + plan.app.currency,
    green,
    white,
    10,
    25,
  );
  band(dash, 2, 1, 9, plan.app.name, navy, white, 20, 44);
  band(dash, 3, 1, 9, plan.purpose, "EDF3F7", ink, 11, 48);
  plan.metrics.forEach((m, i) => {
    const x = 1 + (i % 3) * 3,
      y = 5 + Math.floor(i / 3) * 3;
    band(dash, y, x, x + 2, m.label, navy, white, 11, 35);
    const c = band(dash, y + 1, x, x + 2, { formula: summary(m, refs) }, pale, green, 16, 38);
    c.numFmt = m.op.startsWith("count") ? "#,##0" : formats[refs.get(m.field).field.type];
  });
  const chart = plan.chart,
    g = refs.get(chart.group),
    v = refs.get(chart.field);
  band(dash, 11, 1, 9, chart.title, navy, white, 13, 32);
  band(dash, 12, 1, 2, g.field.label, green, white, 10, 34);
  band(dash, 12, 3, 4, chart.op === "count" ? t("Nombre", "Count") : v.field.label, green, white, 10, 34);
  g.field.options.forEach((_, i) => {
    const r = 13 + i;
    band(dash, r, 1, 2, { formula: g.list + "!" + g.listCol + (i + 6) }, i % 2 ? white : "EDF3F7", ink, 10, 32);
    const args = g.range + ',"="&' + criterion("A" + r);
    const formula = chart.op === "count" ? "COUNTIF(" + args + ")" : "SUMIF(" + args + "," + v.range + ")";
    band(dash, r, 3, 4, { formula }, i % 2 ? white : "EDF3F7", ink, 11, 32).numFmt =
      chart.op === "count" ? "#,##0" : formats[v.field.type];
  });
  let nav = Math.max(23, 14 + g.field.options.length);
  band(dash, nav++, 1, 9, t("ACCÈS DIRECT   /   Cliquez sur un onglet", "WORKSPACE   /   Click to open"), green);
  for (const tab of [guide, ...data, lists]) {
    band(
      dash,
      nav++,
      1,
      9,
      { formula: `HYPERLINK(${quote("#'" + tab.name + "'!A1")},${quote(tab.name)})`, result: tab.name },
      "EDF3F7",
      "165CA0",
      12,
    );
  }
  workPages({ plan, refs, rel, data, guide, lists, dash, record, monthly, t, formats, END, nav, n });
  if (plan.app.protect !== false)
    for (const ws of wb.worksheets)
      await ws.protect("", { autoFilter: true, selectLockedCells: true, selectUnlockedCells: true });
  return chartPackage(await wb.xlsx.writeBuffer(), dash.name, g.field.options.length, monthly);
}
// ExcelJS does not write native charts. Only fixed package paths and dashboard
// coordinates enter this XML, never prompt text or user formulas.
async function chartPackage(buffer, dashboard, count, monthly) {
  const zip = await JSZip.loadAsync(buffer);
  const ns = "http://schemas.openxmlformats.org/";
  const rel = ns + "officeDocument/2006/relationships";
  const drawing = ns + "drawingml/2006/";
  const relation = (type, target) =>
    `<Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
  const content = await zip.file("[Content_Types].xml").async("string");
  const sheet = await zip.file("xl/worksheets/sheet1.xml").async("string");
  if (zip.file("xl/worksheets/_rels/sheet1.xml.rels") || !sheet.includes("</worksheet>"))
    throw new Error("DASHBOARD_LAYOUT_INVALID");
  zip.file(
    "[Content_Types].xml",
    content.replace(
      "</Types>",
      '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' +
        '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>',
    ),
  );
  zip.file("xl/worksheets/sheet1.xml", sheet.replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>'));
  zip.file("xl/worksheets/_rels/sheet1.xml.rels", relation("drawing", "../drawings/drawing1.xml"));
  zip.file("xl/drawings/_rels/drawing1.xml.rels", relation("chart", "../charts/chart1.xml"));
  const marker = (col, row) =>
    `<xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
  zip.file(
    "xl/drawings/drawing1.xml",
    `<xdr:wsDr xmlns:xdr="${drawing}spreadsheetDrawing" xmlns:a="${drawing}main">
    <xdr:twoCellAnchor><xdr:from>${marker(4, 11)}</xdr:from><xdr:to>${marker(9, Math.max(21, 12 + count))}</xdr:to>
    <xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="DOCGPT"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
    <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
    <a:graphic><a:graphicData uri="${drawing}chart"><c:chart xmlns:c="${drawing}chart" xmlns:r="${rel}" r:id="rId1"/></a:graphicData></a:graphic>
    </xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`,
  );
  const range = (col) => "'" + dashboard + "'!$" + col + "$13:$" + col + "$" + (12 + count);
  zip.file(
    "xl/charts/chart1.xml",
    `<c:chartSpace xmlns:c="${drawing}chart" xmlns:a="${drawing}main">
    <c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/><c:barChart><c:barDir val="bar"/><c:grouping val="clustered"/>
    <c:ser><c:idx val="0"/><c:order val="0"/><c:spPr><a:solidFill><a:srgbClr val="07856B"/></a:solidFill></c:spPr>
    <c:cat><c:strRef><c:f>${range("A")}</c:f></c:strRef></c:cat>
    <c:val><c:numRef><c:f>${range("C")}</c:f></c:numRef></c:val></c:ser>
    <c:gapWidth val="65"/><c:axId val="1"/><c:axId val="2"/></c:barChart>
    <c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:tickLblPos val="low"/><c:crossAx val="2"/></c:catAx>
    <c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:majorGridlines/><c:numFmt formatCode="#,##0.##" sourceLinked="0"/><c:crossAx val="1"/></c:valAx>
    </c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`,
  );
  if (monthly) {
    const row = monthly.trendRow;
    const path = "xl/worksheets/sheet" + monthly.id + ".xml";
    const xml = await zip.file(path).async("string");
    zip.file(path, xml.replace("</worksheet>", '<drawing r:id="rId1"/></worksheet>'));
    zip.file(
      "xl/worksheets/_rels/sheet" + monthly.id + ".xml.rels",
      relation("drawing", "../drawings/drawing2.xml"),
    );
    zip.file("xl/drawings/_rels/drawing2.xml.rels", relation("chart", "../charts/chart2.xml"));
    const types = await zip.file("[Content_Types].xml").async("string");
    zip.file(
      "[Content_Types].xml",
      types.replace(
        "</Types>",
        '<Override PartName="/xl/drawings/drawing2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' +
          '<Override PartName="/xl/charts/chart2.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>',
      ),
    );
    const frame = await zip.file("xl/drawings/drawing1.xml").async("string");
    zip.file(
      "xl/drawings/drawing2.xml",
      frame
        .replace(marker(4, 11), marker(3, row))
        .replace(marker(9, Math.max(21, 12 + count)), marker(9, row + 12)),
    );
    const monthlyRange = (c) => "'" + monthly.name + "'!$" + c + "$" + (row + 1) + ":$" + c + "$" + (row + 12);
    zip.file(
      "xl/charts/chart2.xml",
      `<c:chartSpace xmlns:c="${drawing}chart" xmlns:a="${drawing}main">
      <c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/><c:lineChart><c:grouping val="standard"/>
      <c:ser><c:idx val="0"/><c:order val="0"/><c:spPr><a:ln w="32000"><a:solidFill><a:srgbClr val="07856B"/></a:solidFill></a:ln></c:spPr>
      <c:marker><c:symbol val="circle"/><c:size val="5"/></c:marker>
      <c:cat><c:strRef><c:f>${monthlyRange("A")}</c:f></c:strRef></c:cat>
      <c:val><c:numRef><c:f>${monthlyRange("C")}</c:f></c:numRef></c:val></c:ser>
      <c:axId val="1"/><c:axId val="2"/></c:lineChart>
      <c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>
      <c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/></c:valAx>
      </c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`,
    );
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 3 } });
}
