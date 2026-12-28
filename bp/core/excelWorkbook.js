import ExcelJS from "exceljs";
import JSZip from "jszip";

const START = 6,
  ROWS = 500,
  END = START + ROWS - 1;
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

export async function compileWorkbook(plan) {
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
  const refs = new Map();
  let n = 0;
  plan.tables.forEach((table, i) =>
    table.fields.forEach((field, j) => {
      const col = letter(j);
      const r = { col, field, range: "'" + table.name + "'!$" + col + "$" + START + ":$" + col + "$" + END };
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
  for (const [i, table] of plan.tables.entries()) {
    const ws = data[i],
      width = table.fields.length;
    band(ws, 1, 1, width, table.name, navy, white, 17, 38);
    band(ws, 2, 1, width, table.help, pale, ink, 11, 54);
    band(
      ws,
      3,
      1,
      width,
      t(
        "Bleu : saisie    /    Vert : calcul automatique    /    500 lignes",
        "Blue: input    /    Green: automatic    /    500 rows",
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
      columns: table.fields.map((f) => ({ name: f.label, filterButton: true })),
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
      const validation = f.options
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
        if (f.op) cell.value = { formula: rowFormula(f, row, table, refs, en) };
        cell.numFmt = formats[f.type] || (f.op ? "General" : "@");
        cell.font = font(f.op ? green : "165CA0", 11, Boolean(f.op));
        cell.fill = fill(f.op ? (row % 2 ? "EAF8F2" : "DFF3EB") : row % 2 ? white : "F2F7FB");
      }
      const unique = table.fields.some((other) => other.op === "sumBy" && other.args[0] === f.id);
      if (unique || f.op === "below") {
        const condition = unique
          ? "AND(" + col + '6<>"",COUNTIF($' + col + "$6:$" + col + '$505,"="&' + criterion(col + "6") + ")>1)"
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
  }
  for (let i = 1; i <= 9; i++) {
    dash.getColumn(i).width = 14;
    guide.getColumn(i).width = 14;
  }
  band(guide, 1, 1, 9, t("Mode d’emploi", "Getting started"), navy, white, 18, 42);
  const info = en
    ? [
        "Start with setup lists, then enter one record per row (6–505). Only edit blue fields. Green columns contain formulas.",
        "Use one currency (" +
          plan.app.currency +
          "). Enter percentages with %. Enter 0 for a known zero. Blank operands leave a calculation empty.",
        "Use the same ID across registers. Duplicate summary keys are highlighted and block the total. A sum without matching records returns zero.",
        "Dashboard totals include filtered rows. Open in Excel with automatic calculation. Use a copy before making structural edits.",
      ]
    : [
        "Commencez par les listes. Saisissez une opération par ligne (6 à 505) dans les cellules bleues. Les colonnes vertes contiennent les formules.",
        "Utilisez une seule devise (" +
          plan.app.currency +
          "). Saisissez les taux avec %. Indiquez 0 pour un zéro connu. Un opérande vide laisse le calcul vide.",
        "Registres liés : gardez le même code. Les codes en double dans la synthèse sont signalés et bloquent le cumul. Sans correspondance, le cumul vaut zéro.",
        "Le tableau de bord inclut les lignes filtrées. Activez le calcul automatique dans Excel. Gardez une copie avant de modifier la structure.",
      ];
  info.forEach((v, i) => band(guide, i + 3, 1, 9, v, i % 2 ? white : "EDF3F7", ink, 11, 40));
  let noteRow = 8;
  for (const table of plan.tables) {
    band(guide, noteRow++, 1, 9, table.name + "   /   " + table.help, green, white, 11, 42);
    for (const f of table.fields.filter((f) => f.op)) {
      const names = f.args.map((a) => refs.get(a.includes(".") ? a : table.id + "." + a).field.label);
      const sign = { add: "+", sub: "−", mul: "×", div: "÷", days: "−", below: "≤" }[f.op];
      const explanation = sign
        ? names.join(" " + sign + " ")
        : (f.op === "sumBy" ? t("Somme de ", "Sum of ") : t("Recherche de ", "Lookup ")) +
          names[2] +
          " : " +
          names[0] +
          " = " +
          names[1];
      band(guide, noteRow++, 1, 9, f.label + "   /   " + explanation, "F2F7FB", ink, 11, 36);
    }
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
  return chartPackage(await wb.xlsx.writeBuffer(), dash.name, g.field.options.length);
}
// ExcelJS does not write native charts. Only fixed package paths and dashboard
// coordinates enter this XML, never prompt text or user formulas.
async function chartPackage(buffer, dashboard, count) {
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
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 3 } });
}
