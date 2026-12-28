// Offline alternatives are always explicitly identified in the preview.
export function professionProfile({ lang, ctx }) {
  const en = lang === "en";
  const p = ctx.prompt
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const tr = (s) => s.split("|")[en ? 1 : 0] || s.split("|")[0];
  const f = (id, label, type = "text", op, ...args) => ({
    id,
    label: tr(label),
    type,
    ...(op ? { op, args } : {}),
  });
  const money = (id, label, ...args) => f(id, label, "money", ...args);
  const list = (id, label, ...choices) => ({ ...f(id, label, "list"), options: choices.map(tr) });
  const table = (id, name, help, ...fields) => ({ id, name: tr(name), help: tr(help), fields });
  const metric = (label, field, op = "sum") => ({ label: tr(label), field, op });
  const chart = (title, group, field) => ({ title: tr(title), group, field, op: field ? "sum" : "count" });
  const date = f("date", "Date", "date");
  const method = list(
    "method",
    "Règlement|Method",
    "Espèces|Cash",
    "Mobile Money",
    "Carte|Card",
    "Virement|Transfer",
  );
  const profile = (title, purpose, tables, metrics, chart) => ({
    title: tr(title),
    purpose: tr(purpose),
    tables,
    metrics,
    chart,
  });
  const pharmacy = /pharma|medicament|drugstore/.test(p);
  const school = /ecole|eleve|scolair|school|student|tuition/.test(p);
  const budget = /\bong\b|\bngo\b|bailleur|subvention|budget.*(projet|project)|project budget/.test(p);
  if (school || budget) {
    const title = school ? "Frais scolaires|School fees" : "Budget de projet|Project budget";
    return profile(
      title,
      school
        ? "Suivi des frais, règlements et soldes par élève.|Track fees, payments and balances per student."
        : "Suivi des engagements et dépenses par activité.|Track allocations and expenses by activity.",
      [
        table(
          "main",
          school ? "Élèves|Students" : "Activités|Activities",
          school
            ? "Une ligne par matricule pour une année scolaire.|One row per student ID per academic year."
            : "Une ligne par code activité. Indiquez le budget approuvé.|One row per activity with its approved budget.",
          f("id", school ? "Matricule|Student ID" : "Code"),
          f("name", school ? "Nom complet|Full name" : "Activité|Activity"),
          f("unit", school ? "Classe|Class" : "Responsable|Manager"),
          money("budget", school ? "Frais dus|Fees due" : "Budget"),
          money("actual", school ? "Payé|Paid" : "Dépensé|Spent", "sumBy", "id", "payments.id", "payments.amount"),
          money("left", school ? "Reste dû|Balance" : "Disponible|Available", "sub", "budget", "actual"),
          f(
            "rate",
            school ? "Recouvrement|Collection rate" : "Exécution|Spent %",
            "percent",
            "div",
            "actual",
            "budget",
          ),
        ),
        table(
          "payments",
          school ? "Paiements|Payments" : "Dépenses|Expenses",
          school
            ? "Reprenez le matricule exact pour chaque reçu.|Use the exact student ID for each receipt."
            : "Utilisez le code activité associé à la dépense.|Use the matching activity code for each expense.",
          date,
          f("id", school ? "Matricule|Student ID" : "Code"),
          f("ref", "Pièce|Receipt"),
          money("amount", "Montant|Amount"),
          method,
          f(
            "owner",
            school ? "Élève|Student" : "Activité|Activity",
            "text",
            "lookup",
            "id",
            "main.id",
            "main.name",
          ),
        ),
      ],
      [
        metric(school ? "Frais attendus|Expected fees" : "Budget", "main.budget"),
        metric(
          school ? "Règlements affectés|Applied payments" : "Dépenses affectées|Allocated expenses",
          "main.actual",
        ),
        metric(school ? "Reste dû|Balance" : "Disponible|Available", "main.left"),
      ],
      chart(
        school ? "Règlements par mode|Payments by method" : "Dépenses par mode|Expenses by method",
        "payments.method",
        "payments.amount",
      ),
    );
  }
  if (pharmacy || /stock|boutique|inventaire|inventory|retail|magasin|entrepot/.test(p)) {
    const key = pharmacy ? "Lot" : "Référence|SKU";
    const group = pharmacy
      ? list(
          "group",
          "Famille|Family",
          "Médicaments|Medication",
          "Dispositifs|Devices",
          "Hygiène|Hygiene",
          "Autres|Other",
        )
      : list(
          "group",
          "Famille|Family",
          "Alimentation|Food",
          "Équipement|Equipment",
          "Fournitures|Supplies",
          "Autres|Other",
        );
    return profile(
      pharmacy ? "Pharmacie · Lots et ventes|Pharmacy · Lots and sales" : "Stock et ventes|Inventory and sales",
      "Saisissez le stock initial, les entrées et les ventes. Renseignez le seuil pour les alertes.|Enter opening stock, receipts, sales and reorder thresholds.",
      [
        table(
          "items",
          pharmacy ? "Lots" : "Articles|Items",
          "Une ligne par référence unique. Le coût unitaire est saisi manuellement.|One row per unique key. Enter the unit cost manually.",
          f("id", key),
          f("name", "Produit|Product"),
          group,
          ...(pharmacy ? [f("expiry", "Péremption|Expiry", "date")] : []),
          f("open", "Stock initial|Opening stock", "number"),
          money("cost", "Coût unitaire|Unit cost"),
          f("limit", "Seuil|Threshold", "number"),
          f("in", "Entrées|Received", "number", "sumBy", "id", "receipts.id", "receipts.qty"),
          f("out", "Vendus|Sold", "number", "sumBy", "id", "sales.id", "sales.qty"),
          f("gross", "Disponible avant ventes|Before sales", "number", "add", "open", "in"),
          f("left", "Stock restant|On hand", "number", "sub", "gross", "out"),
          money("value", "Valeur en stock|Stock value", "mul", "left", "cost"),
          f("alert", "Réassort|Reorder", "text", "below", "left", "limit"),
        ),
        table(
          "receipts",
          "Entrées|Receipts",
          "Une ligne par livraison. Vérifiez le produit associé au code.|One row per delivery. Verify the matching product.",
          date,
          f("id", key),
          f("product", "Produit|Product", "text", "lookup", "id", "items.id", "items.name"),
          f("vendor", "Fournisseur|Supplier"),
          f("qty", "Quantité|Quantity", "number"),
        ),
        table(
          "sales",
          "Ventes|Sales",
          "Reprenez la référence exacte. Une ligne par article vendu.|Use the exact reference. One row per line item.",
          date,
          f("id", key),
          f("name", "Produit|Product", "text", "lookup", "id", "items.id", "items.name"),
          f("qty", "Quantité|Quantity", "number"),
          money("price", "Prix unitaire|Unit price"),
          money("revenue", "Ventes|Revenue", "mul", "qty", "price"),
          method,
        ),
      ],
      [
        metric("Valeur en stock|Stock value", "items.value"),
        metric("Unités vendues|Units sold", "sales.qty"),
        metric("Chiffre d’affaires|Sales revenue", "sales.revenue"),
      ],
      pharmacy
        ? chart("Valeur du stock par famille|Stock value by family", "items.group", "items.value")
        : chart("Ventes par mode de règlement|Sales by payment method", "sales.method", "sales.revenue"),
    );
  }
  if (/caisse|tresorerie|cash flow|cashflow|depenses|expenses/.test(p)) {
    return profile(
      "Journal de caisse|Cash journal",
      "Suivez les encaissements et décaissements par catégorie.|Track receipts and spending by category.",
      [
        table(
          "cash",
          "Journal",
          "Saisissez 0 du côté inutilisé. Le solde est le flux net de la période saisie.|Enter 0 on the unused side. Balance is the net change over the recorded period.",
          date,
          f("ref", "Référence|Reference"),
          f("desc", "Libellé|Description"),
          list(
            "group",
            "Catégorie|Category",
            "Ventes|Sales",
            "Achats|Purchases",
            "Transport",
            "Loyer|Rent",
            "Autres|Other",
          ),
          method,
          money("income", "Encaissement|Inflow"),
          money("expense", "Décaissement|Outflow"),
          money("net", "Flux net|Net", "sub", "income", "expense"),
        ),
      ],
      [
        metric("Encaissements|Inflows", "cash.income"),
        metric("Décaissements|Outflows", "cash.expense"),
        metric("Solde net|Net balance", "cash.net"),
      ],
      chart("Dépenses par catégorie|Spending by category", "cash.group", "cash.expense"),
    );
  }
  const job = [
    [
      /avocat|juriste|law firm|lawyer|attorney/,
      "Cabinet juridique|Legal practice",
      "Dossier|Case",
      "Honoraires|Fees",
    ],
    [/garage|mecani|atelier|workshop/, "Atelier|Workshop", "Intervention|Job", "Main-d’œuvre|Labour"],
    [
      /consultant|freelance|prestation|agence|invoice|facture/,
      "Prestations|Services",
      "Mission|Assignment",
      "Honoraires|Fees",
    ],
    [
      /location|immobili|loyer|rentals?|tenant/,
      "Gestion locative|Rental management",
      "Bien|Property",
      "Loyer|Rent",
    ],
    [
      /clinique|cabinet medical|hopital|patient|clinic/,
      "Facturation des soins|Clinic billing",
      "Acte|Service",
      "Honoraires|Fees",
    ],
    [/transport|chauffeur|livraison|logistiq|delivery/, "Transport", "Trajet|Trip", "Tarif|Fare"],
  ].find(([pattern]) => pattern.test(p));
  if (!job) return null;
  return profile(
    job[1],
    "Suivez chaque dossier, les frais et les soldes à encaisser.|Track cases, fees and balances due.",
    [
      table(
        "work",
        "Suivi|Tracker",
        "Une ligne par opération. Pour un montant nul, saisissez 0. Utilisez des codes plutôt que des données personnelles.|One row per transaction. Enter 0 when applicable. Use IDs rather than personal data.",
        f("id", "Référence|Reference"),
        date,
        f("client", "Code client|Client ID"),
        f("task", job[2]),
        f("due", "Échéance|Due date", "date"),
        list("status", "Statut|Status", "À traiter|Planned", "En cours|Active", "Terminé|Done", "En retard|Late"),
        money("fee", job[3]),
        money("extra", "Frais annexes|Extras"),
        money("total", "Total", "add", "fee", "extra"),
        money("paid", "Versé|Paid"),
        money("left", "Solde|Balance", "sub", "total", "paid"),
      ),
    ],
    [
      metric("Total facturé|Total billed", "work.total"),
      metric("Payé|Paid", "work.paid"),
      metric("Solde|Balance", "work.left"),
    ],
    chart("Solde par statut|Balance by status", "work.status", "work.left"),
  );
}
// Explicit column briefs work without an AI subscription. The grammar accepts
// only labels and binary operations referencing previous columns.
export function columnProfile({ lang, ctx }) {
  const match = ctx.prompt.match(/(?:^|\n)\s*(?:colonnes|columns)\s*:\s*([^\n]+)/i);
  // A natural-language brief may list fields but ask the AI to infer the calculations.
  if (!match || !match[1].includes("=")) return null;
  const en = lang === "en",
    fields = [];
  const norm = (s) => s.trim().toLowerCase();
  const lookup = (name) => fields.find((f) => norm(f.label) === norm(name));
  const tokens = match[1]
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length < 3 || tokens.length > 15) throw new Error("INVALID_COLUMNS");
  for (const token of tokens) {
    const id = "f" + fields.length;
    const [name, expr, ...tail] = token.split("=").map((s) => s.trim());
    if (!name || tail.length || expr === "") throw new Error("INVALID_COLUMNS");
    if (expr) {
      const parts = expr.match(/^([^+*\/×÷-]+)\s*([+*\/×÷-])\s*([^+*\/×÷-]+)$/);
      if (!parts) throw new Error("INVALID_COLUMNS");
      const a = lookup(parts[1]),
        b = lookup(parts[3]);
      if (!a || !b || a.options || b.options) throw new Error("INVALID_COLUMNS");
      if (a.type === "text") a.type = "number";
      if (b.type === "text") b.type = "number";
      const op = { "+": "add", "-": "sub", "*": "mul", "×": "mul", "/": "div", "÷": "div" }[parts[2]];
      const dates = a.type === "date" || b.type === "date";
      if (dates && !(a.type === b.type && op === "sub")) throw new Error("INVALID_COLUMNS");
      fields.push({
        id,
        label: name,
        type: op !== "div" && [a.type, b.type].includes("money") ? "money" : "number",
        op: dates ? "days" : op,
        args: [a.id, b.id],
      });
    } else {
      const options = name.match(/^(.+?)\s*\[([^\]]+)\]$/);
      if (options)
        fields.push({
          id,
          label: options[1].trim(),
          type: "list",
          options: options[2].split("|").map((o) => o.trim()),
        });
      else
        fields.push({
          id,
          label: name,
          type: /date|échéance/i.test(name)
            ? "date"
            : /prix|tarif|montant|coût|honoraire|versement|avance|prix|acompte|price|cost|fee|amount|paid|salaire/i.test(
                  name,
                )
              ? "money"
              : /quantité|qté|poids|nombre|durée|heures|quantity|hours|units/i.test(name)
                ? "number"
                : "text",
        });
    }
  }
  const calc = fields.filter((f) => f.op).at(-1);
  if (!calc) throw new Error("INVALID_COLUMNS");
  let group = fields.find((f) => f.options);
  if (!group) {
    group = {
      id: "status",
      label: en ? "Progress" : "Avancement",
      type: "list",
      options: en ? ["Planned", "Active", "Done"] : ["À traiter", "En cours", "Terminé"],
    };
    fields.push(group);
  }
  const field = "data." + calc.id;
  const key = "data." + group.id;
  const title = ctx.prompt
    .split(/\n/)[0]
    .replace(/^(colonnes|columns)\s*:.*/i, "")
    .trim();
  const count = en ? "Records" : "Enregistrements";
  const additive = calc.op !== "div";
  const metrics = [
    { label: count, field: "data.f0", op: "count" },
    { label: ((en ? "Average · " : "Moyenne · ") + calc.label).slice(0, 42), field, op: "average" },
  ];
  if (additive) metrics.push({ label: ("Total · " + calc.label).slice(0, 42), field, op: "sum" });
  else metrics.push({ label: group.options[0], field: key, op: "countIf", where: key, equals: group.options[0] });
  return {
    title: title.slice(0, 65) || (en ? "Activity register" : "Registre d’activité"),
    purpose: en
      ? "Custom register from your columns and calculations."
      : "Registre construit à partir de vos colonnes et de vos calculs.",
    tables: [
      {
        id: "data",
        name: en ? "Records" : "Registre",
        fields,
        help: en
          ? "Complete the first column for each record."
          : "Renseignez la première colonne pour chaque opération.",
      },
    ],
    metrics,
    chart: {
      title: ((additive ? calc.label : count) + (en ? " by " : " par ") + group.label).slice(0, 70),
      group: key,
      field: additive ? field : key,
      op: additive ? "sum" : "count",
    },
  };
}
